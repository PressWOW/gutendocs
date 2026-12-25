(() => {
  const { createContext, createElement: h, Fragment, useContext } = wp.element;
  const { InnerBlocks, InspectorControls, useBlockProps, useInnerBlocksProps } = wp.blockEditor;
  const { PanelBody, TextControl } = wp.components;

  const TabsContext =
    window.__gutendocsTabsContext || (window.__gutendocsTabsContext = createContext(null));

  wp.blocks.registerBlockType('gutendocs/tab', {
    edit({ attributes, clientId, setAttributes }) {
      const activeTabId = useContext(TabsContext);
      const isActive = activeTabId === null || activeTabId === clientId;
      const blockProps = useBlockProps({
        className: 'gd-tabs__panel',
        hidden: !isActive,
      });
      const { children, ...innerProps } = useInnerBlocksProps(blockProps, {});

      return h(
        Fragment,
        null,
        h(
          InspectorControls,
          null,
          h(
            PanelBody,
            { title: 'Tab settings', initialOpen: true },
            h(TextControl, {
              label: 'Sync key',
              help: 'Optional key to synchronize matching tabs across the page.',
              placeholder: 'e.g. npm, unix',
              value: attributes.key ?? '',
              onChange: (value) => setAttributes({ key: value || undefined }),
              __nextHasNoMarginBottom: true,
            }),
          ),
        ),
        h('div', innerProps, children),
      );
    },
    save: () => h(InnerBlocks.Content),
  });
})();
