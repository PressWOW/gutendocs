(() => {
  'use strict';

  const { addFilter } = wp.hooks;
  const { createHigherOrderComponent } = wp.compose;
  const { createElement: h, Fragment, useEffect } = wp.element;
  const { InspectorControls } = wp.blockEditor;
  const { PanelBody, TextControl } = wp.components;

  const descriptorCache = new Map();
  const isCoreGrid = (props) => props.name === 'core/group' && props.attributes?.layout?.type === 'grid';

  const lcm = (a, b) => {
    let x = a, y = b;
    while (y) [x, y] = [y, x % y];
    return Math.round((a / (x || 1)) * b);
  };

  function buildGridDescriptor(spec) {
    const keySpec = typeof spec === 'string' ? spec.trim() : '';
    if (!keySpec) return null;
    if (descriptorCache.has(keySpec)) return descriptorCache.get(keySpec);

    const rows = keySpec.split(',').map((r) => r.trim()).filter(Boolean).map((raw) =>
      raw.split(/\s+/).map((t) => (/^[1-9][0-9]*$/.test(t) ? Number(t) : 0)),
    );
    if (!rows.length || rows.some((row) => row.some((v) => !v || v > 12))) {
      descriptorCache.set(keySpec, null);
      return null;
    }

    const sums = rows.map((row) => row.reduce((acc, n) => acc + n, 0));
    const tracks = sums.reduce((acc, sum) => (acc > 60 ? 61 : lcm(acc, sum)), 1);
    if (tracks > 60) {
      descriptorCache.set(keySpec, null);
      return null;
    }

    const spans = rows.flatMap((row, idx) => row.map((w) => Math.round((w * tracks) / sums[idx])));
    const className = `gd-bento-grid-ed-${rows.map((r) => r.join('-')).join('_')}`;
    const sel = `.wp-block-group.gd-bento-grid.${className}`;
    const css = [
      `${sel}{display:grid!important;grid-template-columns:repeat(${tracks},minmax(0,1fr))!important;}`,
      ...spans.map(
        (span, idx) =>
          `${sel}>.wp-block:nth-child(${spans.length}n+${idx + 1}),` +
          `${sel}>:not(.block-list-appender):nth-child(${spans.length}n+${idx + 1}){grid-column:span ${span}!important;}`,
      ),
      `${sel}>.block-list-appender{grid-column:1/-1;}`,
    ].join('');

    const result = { className, css };
    descriptorCache.set(keySpec, result);
    return result;
  }

  function injectStyle(className, css) {
    const id = `marketing-grid-${className}`;
    const iframe = document.querySelector('iframe[name="editor-canvas"]');
    for (const doc of [document, iframe?.contentDocument]) {
      if (!doc?.head) continue;
      let style = doc.getElementById(id);
      if (!style) {
        style = doc.createElement('style');
        style.id = id;
        doc.head.appendChild(style);
      }
      if (style.textContent !== css) style.textContent = css;
    }
  }

  addFilter('blocks.registerBlockType', 'marketing/grid-row-columns-attr', (settings, name) =>
    name !== 'core/group'
      ? settings
      : { ...settings, attributes: { ...settings.attributes, rowColumns: { type: 'string', default: '' } } },
  );

  addFilter('editor.BlockEdit', 'marketing/grid-row-columns-control', createHigherOrderComponent(
    (BlockEdit) => (props) => {
      const active = isCoreGrid(props);
      const spec = active ? props.attributes.rowColumns || '' : '';
      const descriptor = active ? buildGridDescriptor(spec) : null;
      useEffect(() => { if (descriptor) injectStyle(descriptor.className, descriptor.css); }, [descriptor]);
      if (!active) return h(BlockEdit, props);
      return h(Fragment, null,
        h(BlockEdit, props),
        h(InspectorControls, null,
          h(PanelBody, { title: 'Row columns', initialOpen: true },
            h(TextControl, {
              label: 'Fractional units per row',
              placeholder: '2 1, 1 1, 1 2, 1 1',
              value: spec,
              onChange: (value) => props.setAttributes({ rowColumns: value }),
            }),
          ),
        ),
      );
    },
    'withRowColumnsControl',
  ));

  addFilter('editor.BlockListBlock', 'marketing/grid-row-columns-class', createHigherOrderComponent(
    (BlockListBlock) => (props) => {
      const descriptor = isCoreGrid(props) ? buildGridDescriptor(props.attributes.rowColumns) : null;
      if (!descriptor) return h(BlockListBlock, props);
      return h(BlockListBlock, { ...props, className: `${props.className ? `${props.className} ` : ''}gd-bento-grid ${descriptor.className}` });
    },
    'withRowColumnsClass',
  ));
})();
