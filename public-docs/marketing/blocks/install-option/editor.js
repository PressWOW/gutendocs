(() => {
  const { createElement: h, useEffect } = wp.element;
  const { InnerBlocks, useBlockProps } = wp.blockEditor;
  const options = [
    { value: 'macos', label: 'macOS' },
    { value: 'linux', label: 'Linux' },
    { value: 'windows', label: 'Windows' },
  ];

  wp.blocks.registerBlockType('gutendocs/install-option', {
    edit({ attributes, setAttributes }) {
      const slug = attributes.slug || 'macos';
      const title = attributes.title ?? '';

      useEffect(() => {
        if (!attributes.slug) setAttributes({ slug });
      }, [attributes.slug]);

      return h(
        'section',
        useBlockProps({ className: 'gd-install-option', 'data-os': slug }),
        h(
          'div',
          { className: 'gd-install-option__editor-header' },
          h(
            'select',
            {
              className: 'gd-install-option__editor-select',
              'aria-label': 'Operating system',
              value: slug,
              onChange: (event) => setAttributes({ slug: event.target.value }),
            },
            options.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
          ),
          h('input', {
            className: 'gd-install-option__editor-title',
            type: 'text',
            'aria-label': 'Option title',
            placeholder: 'OS heading',
            value: title,
            onChange: (event) => setAttributes({ title: event.target.value }),
          }),
        ),
        h(InnerBlocks),
      );
    },
    save: () => h(InnerBlocks.Content),
  });
})();
