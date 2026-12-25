(() => {
  const { createElement: h } = wp.element;
  const { InnerBlocks, useBlockProps, useInnerBlocksProps } = wp.blockEditor;
  wp.blocks.registerBlockType('gutendocs/cards', {
    variations: [
      {
        name: 'default',
        title: 'Cards',
        icon: 'grid-view',
        isDefault: true,
        innerBlocks: [['gutendocs/card', { title: '' }, [['core/paragraph']]]],
        scope: ['inserter'],
      },
    ],
    edit() {
      const blockProps = useBlockProps();
      const innerProps = useInnerBlocksProps(blockProps, {
        allowedBlocks: ['gutendocs/card'],
      });
      return h('div', innerProps);
    },
    save: () => h(InnerBlocks.Content),
  });
})();
