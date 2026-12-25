import { BuildError } from '../build/errors.js';
import { attribute, escape, markup, stable } from '../content/blocks.js';

function asString(value) {
  return typeof value === 'string' ? value : '';
}

function lineAt(source, offset) {
  if (typeof source !== 'string' || !Number.isInteger(offset) || offset < 0) {
    return null;
  }
  const limit = Math.min(offset, source.length);
  let line = 1;
  for (let i = -1; (i = source.indexOf('\n', i + 1)) !== -1 && i < limit; ) {
    line += 1;
  }
  return line;
}

export function formatBlockRenderWarning(kind, plugin, blockName, location = null) {
  const isInline = plugin?.mappingSource === 'inline';
  const loc = location ? ` (${location})` : '';

  if (kind === 'saved-wrapper') {
    const src = isInline ? '"gutendocs" in block.json' : 'gutendocs.json';
    const target = isInline ? '"gutendocs.render" in block.json' : '"render" in gutendocs.json';
    const rem = isInline ? '"gutendocs" from block.json' : 'gutendocs.json';
    const suffix = `contains raw Gutenberg wrapper HTML; preserving the saved wrapper verbatim instead of generating output from ${src}.`;
    const fix = `Move the wrapper to ${target} with save: () => wp.element.createElement(wp.blockEditor.InnerBlocks.Content), or remove ${rem} to author it as a markup-only block.`;
    return {
      message: `Block "${blockName}" ${suffix}`,
      fix,
      buildMessage: `Warning [blocks]: Block "${blockName}"${loc} ${suffix} ${fix}`,
    };
  }

  const classAttr = plugin?.renderPlan?.classAttr ?? `wp-block-${blockName.replace('/', '-')}`;
  const omit = isInline ? '"gutendocs.render" in block.json' : '"render" in gutendocs.json';
  const add = isInline
    ? 'a "render" object inside "gutendocs" in block.json'
    : 'a "render" object in gutendocs.json';
  const silence = isInline ? '"gutendocs.render": {}' : '"render": {}';
  const suffix = `omits ${omit}; using default <div> with class "${classAttr}" and automatic data-* attributes because the editor save() function is not executed during build.`;
  const fix = `Add ${add} to customize static output, or set ${silence} to silence this warning.`;
  return {
    message: `Block "${blockName}" ${suffix}`,
    fix,
    buildMessage: `Warning [blocks]: Block "${blockName}"${loc} ${suffix} ${fix}`,
  };
}

function renderLocalBlock(plan, attrs, innerHtml) {
  let open = ` class="${attribute(plan.classAttr)}"`;
  for (const { attr, suffix } of plan.data) {
    if (!Object.hasOwn(attrs, attr) || attrs[attr] === undefined) {
      continue;
    }
    const rawValue = typeof attrs[attr] === 'string'
      ? attrs[attr]
      : JSON.stringify(stable(attrs[attr]));
    open += ` data-${suffix}="${attribute(rawValue)}"`;
  }

  const textValue = plan.text && Object.hasOwn(attrs, plan.text.attribute)
    ? attrs[plan.text.attribute]
    : '';
  const textHtml = typeof textValue === 'string' && textValue.length > 0
    ? `<${plan.text.tag}>${escape(textValue)}</${plan.text.tag}>`
    : '';
  return `<${plan.tag}${open}>${textHtml}${innerHtml}</${plan.tag}>`;
}

function renderCode(attrs) {
  const language = asString(attrs.language).trim();
  const title = asString(attrs.title).trim();
  const token = language.toLowerCase().replace(/[^a-z0-9_-]+/g, '');
  const label = title ? `Copy code from ${title}` : 'Copy code';
  const langAttr = language ? ` data-language="${attribute(language)}"` : '';
  const titleHtml = title ? `<span class="gd-code__title">${escape(title)}</span>` : '';
  const langHtml = language ? `<span class="gd-code__lang">${escape(language)}</span>` : '';
  const bodyClass = `gd-code__body${token ? ` language-${token}` : ''}`;

  return [
    `<div class="wp-block-gutendocs-code gd-code" data-gd-code${langAttr}>`,
    '<div class="gd-code__header">',
    titleHtml,
    '<div class="gd-code__actions" data-pagefind-ignore="">',
    langHtml,
    `<button type="button" class="gd-code__copy" data-gd-copy aria-label="${attribute(label)}" data-pagefind-ignore="">Copy</button>`,
    '</div>',
    '<span class="gd-code__status gd-sr-only" role="status" aria-live="polite" aria-atomic="true" data-pagefind-ignore=""></span>',
    '</div>',
    `<pre class="gd-code__pre" tabindex="0"><code class="${bodyClass}">${escape(asString(attrs.content))}</code></pre>`,
    '</div>',
  ].join('\n');
}

function renderTabs(children, group, render) {
  const buttons = [];
  const panels = children.map((child) => {
    if (child.name !== 'gutendocs/tab') {
      return render(child);
    }
    const index = buttons.length;
    const id = `${group}-${index}`;
    const key = asString(child.attrs.key).trim();
    const label = asString(child.attrs.label).trim() || key || `Tab ${index + 1}`;
    const keyAttr = key ? ` data-gd-tab-key="${attribute(key)}"` : '';
    const dataAttrs = `data-gd-tab-label="${attribute(label)}"${keyAttr}`;
    const selected = String(index === 0);
    const tabindex = index === 0 ? 0 : -1;

    buttons.push(
      `<button type="button" class="gd-tabs__tab" role="tab" id="gd-tab-${id}" aria-selected="${selected}" aria-controls="gd-panel-${id}" tabindex="${tabindex}" ${dataAttrs}>${escape(label)}</button>`,
    );
    const hiddenAttr = index > 0 ? ' hidden' : '';
    const panelAttrs = ` role="tabpanel" id="gd-panel-${id}" aria-labelledby="gd-tab-${id}" tabindex="0" ${dataAttrs}${hiddenAttr}`;
    return render(child, panelAttrs);
  });

  const list = buttons.length > 0
    ? `<div class="gd-tabs__list" role="tablist" aria-label="Tabs">${buttons.join('')}</div>`
    : '';
  return `<div class="wp-block-gutendocs-tabs gd-tabs" data-gd-tabs>${list}${panels.join('')}</div>`;
}

function cardTitle(attrs) {
  const href = asString(attrs.href).trim();
  const title = escape(asString(attrs.title) || href);
  const protocol = /^[a-z][a-z0-9+.-]*:/i.exec(href.replace(/[\x00-\x20]/g, ''))?.[0];
  if (!href || (protocol && !/^(https?|mailto|tel):$/i.test(protocol))) {
    return title;
  }
  return `<a href="${attribute(href)}">${title}</a>`;
}

export function buildPostContent(document, options = {}) {
  const { blocks = null, onWarning = null, documentPath } = options ?? {};
  const sourcePath = documentPath ?? document.path ?? '<document>';
  const seenWarnings = new Set();
  let group = 0;

  function emitWarning(kind, blockName, node, buildMessage) {
    if (!onWarning) {
      return;
    }
    const dedup = `${blockName}\0${kind}`;
    if (seenWarnings.has(dedup)) {
      return;
    }
    seenWarnings.add(dedup);
    const line = lineAt(document.source, node.start);
    const loc = line ? `${sourcePath}:${line}` : sourcePath;
    onWarning({
      kind,
      blockName,
      path: sourcePath,
      line,
      message: buildMessage(loc),
    });
  }

  function render(node, panel = '') {
    const { attrs, children, name } = node;
    const plugin = blocks?.get(name) ?? null;
    const isMappedLocal = Boolean(plugin && !plugin.builtin && plugin.mapping && plugin.renderPlan);

    if (node.kind === 'block' && node.parts.some((p) => p.trim())) {
      if (isMappedLocal) {
        emitWarning('saved-wrapper', name, node, (loc) =>
          formatBlockRenderWarning('saved-wrapper', plugin, name, loc).buildMessage,
        );
      }
      return markup(node, children.map((child) => render(child)));
    }

    const body = () => children.map((child) => render(child)).join('\n\n');
    let html;

    switch (name) {
      case 'gutendocs/code':
        html = renderCode(attrs);
        break;
      case 'gutendocs/tabs':
        html = renderTabs(children, group++, render);
        break;
      case 'gutendocs/tab':
        html = `<div class="wp-block-gutendocs-tab gd-tabs__panel"${panel}>${body()}</div>`;
        break;
      case 'gutendocs/callout': {
        const tone = asString(attrs.tone) || 'note';
        const title = asString(attrs.title) || tone[0].toUpperCase() + tone.slice(1);
        html = `<div class="wp-block-gutendocs-callout" role="note" data-tone="${attribute(tone)}"><strong>${escape(title)}</strong>${body()}</div>`;
        break;
      }
      case 'gutendocs/cards':
      case 'gutendocs/steps':
        html = `<div class="wp-block-${name.replace('/', '-')}">${body()}</div>`;
        break;
      case 'gutendocs/card':
        html = `<article class="wp-block-gutendocs-card"><strong>${cardTitle(attrs)}</strong>${body()}</article>`;
        break;
      case 'gutendocs/since':
        html = `<span class="wp-block-gutendocs-since"><span>${escape(asString(attrs.version))}</span></span>${body()}`;
        break;
      default: {
        if (!isMappedLocal) {
          return markup(node, children.map((child) => render(child)));
        }
        const validation = plugin.resolveAttributes(attrs);
        if (!validation.ok) {
          const line = lineAt(document.source, node.start);
          const loc = line ? `${sourcePath}:${line}` : sourcePath;
          let prefix = `invalid attribute "${validation.key}"`;
          if (validation.kind === 'missing-required') {
            prefix = `missing required attribute "${validation.key}"`;
          } else if (validation.kind === 'unknown') {
            prefix = `unknown attribute "${validation.key}"`;
          }
          throw new BuildError(
            `${loc}: ${prefix} on block "${name}": ${validation.reason}`,
            {
              stage: 'build',
              path: sourcePath,
              hint: validation.hint,
            },
          );
        }
        if (!plugin.renderPlan.explicitRender) {
          emitWarning('default-render', name, node, (loc) =>
            formatBlockRenderWarning('default-render', plugin, name, loc).buildMessage,
          );
        }
        html = renderLocalBlock(plugin.renderPlan, validation.attrs, body());
        break;
      }
    }

    return markup({ ...node, parts: [html], single: false }, []);
  }

  return document.tree.children.map((child) => render(child)).join('\n\n');
}
