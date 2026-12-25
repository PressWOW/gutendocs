(() => {
  const { createElement: h, Fragment } = wp.element;
  const { BlockControls, InnerBlocks, RichText, useBlockProps, useInnerBlocksProps } = wp.blockEditor;
  const { ToolbarDropdownMenu, ToolbarGroup } = wp.components;

  const TONES = [
    { value: 'note', label: 'Note', icon: 'info-outline' },
    { value: 'tip', label: 'Tip', icon: 'lightbulb' },
    { value: 'warning', label: 'Warning', icon: 'warning' },
    { value: 'danger', label: 'Danger', icon: 'dismiss' },
  ];

  let entityDecoder = null;

  function toRichTextValue(text) {
    return String(text || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function fromRichTextValue(html) {
    const stripped = String(html || '')
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]*>/g, '');
    let decoded;
    if (typeof document !== 'undefined') {
      entityDecoder = entityDecoder || document.createElement('textarea');
      entityDecoder.innerHTML = stripped;
      decoded = entityDecoder.value;
    } else {
      decoded = stripped
        .replace(/&nbsp;/gi, ' ')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#0*39;|&#x0*27;/gi, "'")
        .replace(/&amp;/g, '&');
    }
    return decoded.replace(/\u00a0/g, ' ').replace(/[\r\n]+/g, ' ');
  }

  wp.blocks.registerBlockType('gutendocs/callout', {
    variations: [
      {
        name: 'note',
        title: 'Callout',
        icon: 'info-outline',
        isDefault: true,
        attributes: { tone: 'note' },
        innerBlocks: [['core/paragraph']],
        scope: ['inserter'],
      },
    ],
    edit({ attributes, setAttributes }) {
      const tone = attributes.tone || 'note';
      const activeTone = TONES.find((item) => item.value === tone) || TONES[0];
      const blockProps = useBlockProps({ role: 'note', 'data-tone': tone });
      const { children, ...innerProps } = useInnerBlocksProps(blockProps, {});

      const toneControls = TONES.map((item) => ({
        title: item.label,
        icon: item.icon,
        isActive: tone === item.value,
        role: 'menuitemradio',
        onClick: () => setAttributes({ tone: item.value }),
      }));

      return h(
        Fragment,
        null,
        h(
          BlockControls,
          { group: 'block' },
          h(
            ToolbarGroup,
            null,
            h(ToolbarDropdownMenu, {
              icon: activeTone.icon,
              label: 'Callout tone: ' + activeTone.label,
              controls: toneControls,
            }),
          ),
        ),
        h(
          'div',
          innerProps,
          h(RichText, {
            tagName: 'strong',
            className: 'gd-callout__title',
            allowedFormats: [],
            disableLineBreaks: true,
            'aria-label': 'Callout title',
            placeholder: activeTone.label,
            value: toRichTextValue(attributes.title),
            onChange: (next) => setAttributes({ title: fromRichTextValue(next) || undefined }),
          }),
          children,
        ),
      );
    },
    save: () => h(InnerBlocks.Content),
  });
})();
