(() => {
  const { createElement: h } = wp.element;
  const { InnerBlocks, useBlockProps, useInnerBlocksProps } = wp.blockEditor;
  wp.blocks.registerBlockType('gutendocs/steps', {
    edit() {
      const blockProps = useBlockProps();
      const innerProps = useInnerBlocksProps(blockProps, {
        allowedBlocks: ['core/list'],
        template: [['core/list', { ordered: true }]],
        templateLock: 'insert',
      });
      return h('div', innerProps);
    },
    save: () => h(InnerBlocks.Content),
  });
})();
