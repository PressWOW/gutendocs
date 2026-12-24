(() => {
  const { createElement: h } = wp.element;
  const { InnerBlocks, useBlockProps } = wp.blockEditor;
  wp.blocks.registerBlockType('gutendocs/callout', {
    edit({ attributes, setAttributes }) {
      const tone = attributes.tone || 'note';
      wp.element.useEffect(() => {
        if (!attributes.tone) setAttributes({ tone });
      }, [attributes.tone]);
      return h(
        'div',
        useBlockProps({ role: 'note', 'data-tone': tone }),
        h(
          'select',
          { 'aria-label': 'Tone', value: tone, onChange: (e) => setAttributes({ tone: e.target.value }) },
          ['note', 'tip', 'warning', 'danger'].map((value) => h('option', { value, key: value }, value)),
        ),
        h('input', {
          'aria-label': 'Callout title',
          placeholder: 'Optional title',
          value: attributes.title ?? '',
          onChange: (e) => setAttributes({ title: e.target.value || undefined }),
        }),
        h(InnerBlocks),
      );
    },
    save: () => h(InnerBlocks.Content),
  });
})();
