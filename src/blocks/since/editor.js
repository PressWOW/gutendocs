(() => {
  const { createElement: h } = wp.element;
  const { InnerBlocks, PlainText, useBlockProps, useInnerBlocksProps } = wp.blockEditor;

  if (
    wp.richText &&
    typeof wp.richText.registerFormatType === 'function' &&
    !wp.data?.select?.('core/rich-text')?.getFormatType?.('gutendocs/inline-since')
  ) {
    wp.richText.registerFormatType('gutendocs/inline-since', {
      title: 'Version badge',
      tagName: 'span',
      className: 'gd-since-inline',
    });
  }

  function preventLineBreak(event) {
    if (event.key === 'Enter') {
      event.preventDefault();
    }
  }

  wp.blocks.registerBlockType('gutendocs/since', {
    edit({ attributes, isSelected, setAttributes }) {
      const version = attributes.version ?? '';
      const placeholder = 'v1.0';
      const blockProps = useBlockProps();
      const { children, ...innerProps } = useInnerBlocksProps(blockProps, {
        renderAppender: isSelected ? undefined : false,
      });

      return h(
        'div',
        innerProps,
        h(
          'span',
          { className: 'gd-since__badge' },
          h('span', { className: 'gd-since__sizer', 'aria-hidden': 'true' }, (version || placeholder) + '\u200b'),
          h(PlainText, {
            className: 'gd-since__input',
            'aria-label': 'Version',
            placeholder,
            value: version,
            onChange: (value) => setAttributes({ version: value.replace(/[\r\n]+/g, '') }),
            onKeyDown: preventLineBreak,
          }),
        ),
        children,
      );
    },
    save: () => h(InnerBlocks.Content),
  });
})();
