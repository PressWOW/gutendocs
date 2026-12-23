(() => {
  const { createElement: h } = wp.element;
  const { InnerBlocks, useBlockProps } = wp.blockEditor;
  wp.blocks.registerBlockType('gutendocs/tabs', {
    edit() {
      return h(
        'div',
        useBlockProps({ className: 'gd-tabs gd-tabs__editor-panels' }),
        h(InnerBlocks, {
          allowedBlocks: ['gutendocs/tab'],
          template: [
            ['gutendocs/tab', { label: 'Tab 1' }],
            ['gutendocs/tab', { label: 'Tab 2' }],
          ],
        }),
      );
    },
    save: () => h(InnerBlocks.Content),
  });
})();
