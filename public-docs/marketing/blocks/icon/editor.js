(() => {
  'use strict';

  const { createElement: h, Fragment } = wp.element;
  const { InspectorControls, useBlockProps } = wp.blockEditor;
  const { ColorPalette, PanelBody, SelectControl } = wp.components;

  const { paths: PATHS = {}, special: SPECIAL = {}, colors: COLOR_MAP = {
    ice: '#9adfff', copper: '#ffc397', mint: '#acdfcc', text: '#eff6fc', muted: '#adbbc9',
  } } = window.marketingIconData || {};

  const ICON_OPTIONS = [
    ...Object.keys(PATHS).map((value) => ({ value, label: value[0].toUpperCase() + value.slice(1).replace(/-/g, ' ') })),
    { value: 'spotlight-editors', label: 'Spotlight: Two editors' },
    { value: 'spotlight-search', label: 'Spotlight: Search' },
    { value: 'flow-arrow', label: 'Flow down-arrow' },
  ];

  const COLOR_OPTIONS = Object.entries(COLOR_MAP).map(([slug, color]) => ({
    slug, name: slug[0].toUpperCase() + slug.slice(1), color,
  }));
  const SLUG_BY_HEX = Object.fromEntries(COLOR_OPTIONS.map((c) => [c.color.toLowerCase(), c.slug]));

  const SIZE_OPTIONS = [
    { label: 'Control (21px)', value: 'sm' },
    { label: 'Tile (35px)', value: 'md' },
    { label: 'Large (48px)', value: 'lg' },
    { label: 'Spotlight (180px)', value: 'drawing' },
    { label: 'Flow arrow (25px)', value: 'flow' },
  ];

  const resolveHex = (color) =>
    COLOR_MAP[color] || (typeof color === 'string' && /^#[0-9a-f]{3,8}$/i.test(color) ? color : '#9adfff');

  wp.blocks.registerBlockType('marketing/icon', {
    edit: ({ attributes, setAttributes }) => {
      const icon = attributes.icon || 'core-blocks';
      const size = attributes.size || 'md';
      const hex = resolveHex(attributes.color);
      const blockProps = useBlockProps({ className: `gd-icon is-size-${size}`, style: { color: hex } });

      const chooseIcon = (nextIcon) => {
        const patch = { icon: nextIcon };
        if (nextIcon.startsWith('spotlight-')) patch.size = 'drawing';
        else if (nextIcon === 'flow-arrow') patch.size = 'flow';
        else if (size === 'drawing' || size === 'flow') patch.size = 'md';
        setAttributes(patch);
      };

      const preview = SPECIAL[icon]
        ? h('div', { ...blockProps, dangerouslySetInnerHTML: { __html: SPECIAL[icon] } })
        : h('div', blockProps,
            h('svg', { className: 'gd-icon-stroke', viewBox: '0 0 24 24', 'aria-hidden': 'true' },
              h('path', { d: PATHS[icon] || PATHS['core-blocks'] || '' }),
            ),
          );

      return h(Fragment, null,
        h(InspectorControls, null,
          h(PanelBody, { title: 'Icon', initialOpen: true },
            h(SelectControl, { label: 'Icon', value: icon, options: ICON_OPTIONS, onChange: chooseIcon }),
            h(SelectControl, { label: 'Size', value: size, options: SIZE_OPTIONS, onChange: (value) => setAttributes({ size: value }) }),
            h('p', { className: 'components-base-control__label' }, 'Color'),
            h(ColorPalette, {
              colors: COLOR_OPTIONS,
              value: hex,
              clearable: false,
              onChange: (nextHex) => nextHex && setAttributes({ color: SLUG_BY_HEX[nextHex.toLowerCase()] || nextHex }),
            }),
          ),
        ),
        preview,
      );
    },
    save: () => null,
  });
})();
