(() => {
  'use strict';

  const { createElement: h, Fragment } = wp.element;
  const { InspectorControls, useBlockProps } = wp.blockEditor;
  const { PanelBody, TextControl } = wp.components;

  wp.blocks.registerBlockType('marketing/terminal', {
    edit: ({ attributes, setAttributes }) => {
      const title = attributes.title || 'Terminal';
      const content = attributes.content || '';
      const lines = content ? content.split(/\r?\n/) : [''];

      return h(
        Fragment,
        null,
        h(
          InspectorControls,
          null,
          h(PanelBody, { title: 'Terminal', initialOpen: true },
            h(TextControl, { label: 'Header title', value: title, onChange: (value) => setAttributes({ title: value }) }),
          ),
        ),
        h(
          'div',
          useBlockProps({ className: 'gd-terminal-session is-editor-preview' }),
          h('div', { className: 'gd-terminal-session__header' },
            h('span', { className: 'gd-terminal-session__title' }, title),
            h('span', { className: 'gd-terminal-session__copy-preview', 'aria-hidden': 'true' }, 'Copy'),
          ),
          h('div', { className: 'gd-terminal-session__editor' },
            h('div', { className: 'gd-terminal-session__gutter', 'aria-hidden': 'true' },
              lines.map((_, idx) => h('span', { key: idx }, '$')),
            ),
            h('textarea', {
              className: 'gd-terminal-session__input',
              'aria-label': 'Terminal commands (one per line)',
              placeholder: 'gutendocs init my-docs\ncd my-docs\ngutendocs edit',
              rows: Math.max(2, lines.length),
              spellCheck: false,
              value: content,
              onChange: (event) => setAttributes({ content: event.target.value }),
            }),
          ),
        ),
      );
    },
    save: () => null,
  });
})();
