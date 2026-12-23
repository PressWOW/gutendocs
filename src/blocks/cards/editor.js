(() => {
  const { createElement: h } = wp.element;
  const { InnerBlocks, useBlockProps } = wp.blockEditor;
  wp.blocks.registerBlockType('gutendocs/cards', {
    edit() {
      return h(
        'div',
        useBlockProps(),
        h(InnerBlocks, {
          allowedBlocks: ['gutendocs/card'],
          template: [['gutendocs/card', { title: 'Card' }]],
        }),
      );
    },
    save: () => h(InnerBlocks.Content),
  });
})();
