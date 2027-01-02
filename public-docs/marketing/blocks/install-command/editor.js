(() => {
  'use strict';

  const { createElement: h } = wp.element;
  const { useBlockProps } = wp.blockEditor;

  wp.blocks.registerBlockType('marketing/install-command', {
    edit: () =>
      h(
        'div',
        useBlockProps({ className: 'gd-install' }),
        h('p', { className: 'gd-install__prompt' }, 'Install Gutendocs in one line:'),
        h('div', { className: 'gd-install__command', 'aria-hidden': 'true' },
          h('code', null, 'npm install -g @presswow/gutendocs'),
        ),
        h('small', { className: 'gd-install__note' }, 'Requires Node.js \u226524.18.0 and npm \u226511.16.0.'),
      ),
    save: () => null,
  });
})();
