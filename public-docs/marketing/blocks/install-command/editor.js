(() => {
  'use strict';

  const { createElement: h } = wp.element;
  const { useBlockProps } = wp.blockEditor;

  wp.blocks.registerBlockType('marketing/install-command', {
    edit: () =>
      h(
        'div',
        useBlockProps({ className: 'gd-install' }),
        h('div', { className: 'gd-install__platforms', 'aria-hidden': 'true' },
          h('span', { className: 'gd-install__tab is-active' }, 'macOS'),
          h('span', { className: 'gd-install__tab' }, 'Windows'),
          h('span', { className: 'gd-install__tab' }, 'Linux'),
        ),
        h('div', { className: 'gd-install__command', 'aria-hidden': 'true' },
          h('code', null, 'curl -fsSL https://gutendocs.com/install.sh | bash'),
        ),
        h('small', { className: 'gd-install__note' }, "Requires Node.js \u226524.18.0 and npm \u226511.16.0 - that's all."),
      ),
    save: () => null,
  });
})();
