(() => {
  const { createElement: h } = wp.element;
  const { InnerBlocks, useBlockProps } = wp.blockEditor;
  wp.blocks.registerBlockType('gutendocs/steps', {
    edit() {
      return h(
        'div',
        useBlockProps(),
        h(InnerBlocks, {
          allowedBlocks: ['core/list'],
          template: [['core/list', { ordered: true }]],
          templateLock: 'insert',
        }),
      );
    },
    save: () => h(InnerBlocks.Content),
  });
})();
