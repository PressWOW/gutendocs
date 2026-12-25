(() => {
  const { createElement: h } = wp.element;
  const { PlainText, useBlockProps } = wp.blockEditor;

  function preventLineBreak(event) {
    if (event.key === 'Enter') {
      event.preventDefault();
    }
  }

  wp.blocks.registerBlockType('gutendocs/code', {
    edit({ attributes, setAttributes }) {
      return h(
        'div',
        useBlockProps({ className: 'gd-code' }),
        h(
          'div',
          { className: 'gd-code__header' },
          h(PlainText, {
            className: 'gd-code__title gd-code__title-editor',
            'aria-label': 'Filename',
            placeholder: 'Filename',
            value: attributes.title ?? '',
            onChange: (value) => setAttributes({ title: value.replace(/[\r\n]+/g, '') }),
            onKeyDown: preventLineBreak,
          }),
          h(
            'div',
            { className: 'gd-code__actions' },
            h(PlainText, {
              className: 'gd-code__lang gd-code__lang-editor',
              'aria-label': 'Language',
              placeholder: 'language',
              value: attributes.language ?? '',
              onChange: (value) => setAttributes({ language: value.replace(/[\r\n]+/g, '') }),
              onKeyDown: preventLineBreak,
            }),
          ),
        ),
        h(
          'div',
          { className: 'gd-code__pre' },
          h(PlainText, {
            className: 'gd-code__body gd-code__body-editor',
            'aria-label': 'Code',
            placeholder: 'Write code…',
            wrap: 'off',
            value: attributes.content ?? '',
            onChange: (content) => setAttributes({ content }),
          }),
        ),
      );
    },
    save: () => null,
  });
})();
