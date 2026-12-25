(() => {
  const { createElement: h, Fragment, useEffect, useState } = wp.element;
  const { BlockControls, InnerBlocks, RichText, useBlockProps, useInnerBlocksProps } = wp.blockEditor;
  const { Button, Popover, TextControl, ToolbarButton, ToolbarGroup } = wp.components;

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

  wp.blocks.registerBlockType('gutendocs/card', {
    variations: [
      {
        name: 'default',
        title: 'Card',
        icon: 'index-card',
        isDefault: true,
        attributes: { title: '' },
        innerBlocks: [['core/paragraph']],
        scope: ['inserter'],
      },
    ],
    edit({ attributes, isSelected, setAttributes }) {
      const [isLinkOpen, setIsLinkOpen] = useState(false);
      const [draftHref, setDraftHref] = useState(attributes.href ?? '');
      const [popoverAnchor, setPopoverAnchor] = useState(null);

      useEffect(() => {
        if (!isSelected && isLinkOpen) {
          setIsLinkOpen(false);
        }
      }, [isSelected, isLinkOpen]);

      const hasLink = Boolean(attributes.href && attributes.href.trim());
      const blockProps = useBlockProps();
      const { children, ...innerProps } = useInnerBlocksProps(blockProps, {});

      function openPopover() {
        setDraftHref(attributes.href ?? '');
        setIsLinkOpen(true);
      }

      function closePopover() {
        setIsLinkOpen(false);
      }

      function applyLink(event) {
        event.preventDefault();
        const nextHref = draftHref.trim();
        setAttributes({ href: nextHref || undefined });
        setIsLinkOpen(false);
      }

      function removeLink() {
        setAttributes({ href: undefined });
        setDraftHref('');
        setIsLinkOpen(false);
      }

      return h(
        Fragment,
        null,
        h(
          BlockControls,
          { group: 'block' },
          h(
            ToolbarGroup,
            null,
            h(ToolbarButton, {
              ref: setPopoverAnchor,
              icon: 'admin-links',
              label: hasLink ? 'Edit card link' : 'Add card link',
              isPressed: hasLink,
              'aria-expanded': isLinkOpen,
              onClick: () => (isLinkOpen ? closePopover() : openPopover()),
            }),
          ),
        ),
        isSelected &&
          isLinkOpen &&
          h(
            Popover,
            {
              anchor: popoverAnchor,
              placement: 'bottom-start',
              focusOnMount: 'firstElement',
              onClose: closePopover,
              shift: true,
            },
            h(
              'form',
              { className: 'gd-card__link-popover', onSubmit: applyLink },
              h(TextControl, {
                label: 'Card link',
                placeholder: '/guide/ or https://example.com',
                value: draftHref,
                onChange: setDraftHref,
                __nextHasNoMarginBottom: true,
              }),
              h(
                'div',
                { className: 'gd-card__link-actions' },
                hasLink &&
                  h(
                    Button,
                    {
                      type: 'button',
                      variant: 'tertiary',
                      isDestructive: true,
                      onClick: removeLink,
                    },
                    'Remove',
                  ),
                h(
                  Button,
                  {
                    variant: 'primary',
                    type: 'submit',
                  },
                  'Apply',
                ),
              ),
            ),
          ),
        h(
          'article',
          innerProps,
          h(RichText, {
            tagName: 'strong',
            className: hasLink ? 'gd-card__title is-linked' : 'gd-card__title',
            allowedFormats: [],
            disableLineBreaks: true,
            'aria-label': 'Card title',
            placeholder: 'Card title',
            value: toRichTextValue(attributes.title),
            onChange: (next) => setAttributes({ title: fromRichTextValue(next) }),
          }),
          children,
        ),
      );
    },
    save: () => h(InnerBlocks.Content),
  });
})();
