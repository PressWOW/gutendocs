(() => {
  const { createElement: h } = wp.element;
  const { InnerBlocks, useBlockProps } = wp.blockEditor;
  wp.blocks.registerBlockType('gutendocs/tab', {
    edit({ attributes, setAttributes }) {
      return h(
        'section',
        useBlockProps({ className: 'gd-tab-editor' }),
        h(
          'div',
          { className: 'gd-tab-editor__header' },
          h('input', {
            className: 'gd-tab-editor__label-input',
            'aria-label': 'Tab label',
            placeholder: 'Tab label',
            value: attributes.label ?? '',
            onChange: (e) => setAttributes({ label: e.target.value }),
          }),
          h('input', {
            'aria-label': 'Sync key',
            placeholder: 'Optional sync key',
            value: attributes.key ?? '',
            onChange: (e) => setAttributes({ key: e.target.value || undefined }),
          }),
        ),
        h(InnerBlocks),
      );
    },
    save: () => h(InnerBlocks.Content),
  });
})();
