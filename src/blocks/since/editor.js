(() => {
  const { createElement: h } = wp.element;
  const { InnerBlocks, useBlockProps } = wp.blockEditor;
  wp.blocks.registerBlockType('gutendocs/since', {
    edit({ attributes, setAttributes }) {
      return h(
        'div',
        useBlockProps(),
        h('input', {
          'aria-label': 'Version',
          placeholder: 'v1.2+',
          value: attributes.version ?? '',
          onChange: (e) => setAttributes({ version: e.target.value }),
        }),
        h(InnerBlocks),
      );
    },
    save: () => h(InnerBlocks.Content),
  });
})();
