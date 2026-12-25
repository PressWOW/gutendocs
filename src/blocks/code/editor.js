(() => {
  const { createElement: h } = wp.element;
  const { PlainText, useBlockProps } = wp.blockEditor;

  wp.blocks.registerBlockType('gutendocs/code', {
    edit({ attributes, setAttributes }) {
      return h(
        'div',
        useBlockProps({ className: 'gd-code' }),
        h(
          'div',
          { className: 'gd-code__header' },
          h('input', {
            className: 'gd-code__title-input',
            'aria-label': 'Filename',
            placeholder: 'Filename',
            value: attributes.title ?? '',
            onChange: (event) => setAttributes({ title: event.target.value }),
          }),
          h('input', {
            className: 'gd-code__lang-input',
            'aria-label': 'Language',
            placeholder: 'Language',
            value: attributes.language ?? '',
            onChange: (event) => setAttributes({ language: event.target.value }),
          }),
        ),
        h(
          'div',
          { className: 'gd-code__editor-body' },
          h(PlainText, {
            className: 'gd-code__textarea',
            'aria-label': 'Code',
            placeholder: 'Write code…',
            value: attributes.content ?? '',
            onChange: (content) => setAttributes({ content }),
          }),
        ),
      );
    },
    save: () => null,
  });
})();
