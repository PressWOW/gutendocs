(() => {
  const { createElement: h } = wp.element;
  const { InnerBlocks, useBlockProps } = wp.blockEditor;
  wp.blocks.registerBlockType('gutendocs/card', {
    edit({ attributes, setAttributes }) {
      return h(
        'article',
        useBlockProps(),
        h('input', {
          'aria-label': 'Card title',
          placeholder: 'Card title',
          value: attributes.title ?? '',
          onChange: (e) => setAttributes({ title: e.target.value }),
        }),
        h('input', {
          'aria-label': 'Card link',
          placeholder: 'Optional link',
          value: attributes.href ?? '',
          onChange: (e) => setAttributes({ href: e.target.value || undefined }),
        }),
        h(InnerBlocks),
      );
    },
    save: () => h(InnerBlocks.Content),
  });
})();
