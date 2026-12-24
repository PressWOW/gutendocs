import { BuildError } from '../build/errors.js';
import { attribute, escape, markup, stable } from '../content/blocks.js';

const string = (value) => (typeof value === 'string' ? value : '');

function lineAt(source, offset) {
  if (typeof source !== 'string' || !Number.isInteger(offset) || offset < 0) return null;
  const limit = Math.min(offset, source.length);
  let line = 1;
  let index = -1;
  while ((index = source.indexOf('\n', index + 1)) !== -1 && index < limit) {
    line++;
  }
  return line;
}

function formatLocation(sourcePath, line) {
  return line ? `${sourcePath}:${line}` : sourcePath;
}

/**
 * Format source-aware warning text and actionable fixes shared between
 * `buildPostContent()` and `gutendocs check`.
 *
 * @param {'default-render'|'saved-wrapper'} kind
 * @param {object|null} plugin
 * @param {string} blockName
 * @param {string|null} [location]
 * @returns {{ message: string, fix: string, buildMessage: string }}
 */
export function formatBlockRenderWarning(kind, plugin, blockName, location = null) {
  const isInline = plugin?.mappingSource === 'inline';
  const locSuffix = location ? ` (${location})` : '';

  if (kind === 'saved-wrapper') {
    const sourceDesc = isInline ? '"gutendocs" in block.json' : 'gutendocs.json';
    const renderTarget = isInline ? '"gutendocs.render" in block.json' : '"render" in gutendocs.json';
    const removeTarget = isInline ? '"gutendocs" from block.json' : 'gutendocs.json';
    const suffix = `contains raw Gutenberg wrapper HTML; preserving the saved wrapper verbatim instead of generating output from ${sourceDesc}.`;
    const fix = `Move the wrapper to ${renderTarget} with save: () => wp.element.createElement(wp.blockEditor.InnerBlocks.Content), or remove ${removeTarget} to author it as a markup-only block.`;
    return {
      message: `Block "${blockName}" ${suffix}`,
      fix,
      buildMessage: `Warning [blocks]: Block "${blockName}"${locSuffix} ${suffix} ${fix}`,
    };
  }

  const classAttr = plugin?.renderPlan?.classAttr ?? `wp-block-${blockName.replace('/', '-')}`;
  const omitTarget = isInline ? '"gutendocs.render" in block.json' : '"render" in gutendocs.json';
  const addHint = isInline ? 'a "render" object inside "gutendocs" in block.json' : 'a "render" object in gutendocs.json';
  const silenceKey = isInline ? '"gutendocs.render": {}' : '"render": {}';
  const suffix = `omits ${omitTarget}; using default <div> with class "${classAttr}" and automatic data-* attributes because the editor save() function is not executed during build.`;
  const fix = `Add ${addHint} to customize static output, or set ${silenceKey} to silence this warning.`;
  return {
    message: `Block "${blockName}" ${suffix}`,
    fix,
    buildMessage: `Warning [blocks]: Block "${blockName}"${locSuffix} ${suffix} ${fix}`,
  };
}

function serializeDataValue(value) {
  if (typeof value === 'string') return value;
  return JSON.stringify(stable(value));
}

function renderLocalBlock(plan, resolvedAttrs, innerHtml) {
  let openAttrs = ` class="${attribute(plan.classAttr)}"`;
  for (const { attr, suffix } of plan.data) {
    if (!Object.hasOwn(resolvedAttrs, attr) || resolvedAttrs[attr] === undefined) continue;
    openAttrs += ` data-${suffix}="${attribute(serializeDataValue(resolvedAttrs[attr]))}"`;
  }
  let textHtml = '';
  if (plan.text && Object.hasOwn(resolvedAttrs, plan.text.attribute)) {
    const textValue = resolvedAttrs[plan.text.attribute];
    if (typeof textValue === 'string' && textValue.length > 0) {
      textHtml = `<${plan.text.tag}>${escape(textValue)}</${plan.text.tag}>`;
    }
  }
  return `<${plan.tag}${openAttrs}>${textHtml}${innerHtml}</${plan.tag}>`;
}

function code(attrs) {
  const language = string(attrs.language).trim();
  const title = string(attrs.title).trim();
  const token = language.toLowerCase().replace(/[^a-z0-9_-]+/g, '');
  const label = title ? 'Copy code from ' + title : 'Copy code';
  return `<div class="wp-block-gutendocs-code gd-code" data-gd-code${language ? ' data-language="' + attribute(language) + '"' : ''}>
<div class="gd-code__header">
${title ? '<span class="gd-code__title">' + escape(title) + '</span>' : ''}
<div class="gd-code__actions" data-pagefind-ignore="">
${language ? '<span class="gd-code__lang">' + escape(language) + '</span>' : ''}
<button type="button" class="gd-code__copy" data-gd-copy aria-label="${attribute(label)}" data-pagefind-ignore="">Copy</button>
</div>
<span class="gd-code__status gd-sr-only" role="status" aria-live="polite" aria-atomic="true" data-pagefind-ignore=""></span>
</div>
<pre class="gd-code__pre" tabindex="0"><code class="gd-code__body${token ? ' language-' + token : ''}">${escape(string(attrs.content))}</code></pre>
</div>`;
}

function tabs(children, group, render) {
  const buttons = [];
  const panels = children.map((child) => {
    if (child.name !== 'gutendocs/tab') return render(child);
    const i = buttons.length;
    const id = group + '-' + i;
    const key = string(child.attrs.key).trim();
    const label = string(child.attrs.label).trim() || key || 'Tab ' + (i + 1);
    let data = 'data-gd-tab-label="' + attribute(label) + '"';
    if (key) data += ' data-gd-tab-key="' + attribute(key) + '"';
    buttons.push(
      `<button type="button" class="gd-tabs__tab" role="tab" id="gd-tab-${id}" aria-selected="${!i}" aria-controls="gd-panel-${id}" tabindex="${i ? -1 : 0}" ${data}>${escape(label)}</button>`,
    );
    return render(
      child,
      ` role="tabpanel" id="gd-panel-${id}" aria-labelledby="gd-tab-${id}" tabindex="0" ${data}${i ? ' hidden' : ''}`,
    );
  });
  const list = buttons.length
    ? '<div class="gd-tabs__list" role="tablist" aria-label="Tabs">' + buttons.join('') + '</div>'
    : '';
  return '<div class="wp-block-gutendocs-tabs gd-tabs" data-gd-tabs>' + list + panels.join('') + '</div>';
}

function cardTitle(attrs) {
  const href = string(attrs.href).trim();
  const title = escape(string(attrs.title) || href);
  // Keep relative targets intact for the build's normal link validation pass.
  const protocol = /^[a-z][a-z0-9+.-]*:/i.exec(href.replace(/[\x00-\x20]/g, ''))?.[0];
  if (!href || (protocol && !/^(https?|mailto|tel):$/i.test(protocol))) return title;
  return '<a href="' + attribute(href) + '">' + title + '</a>';
}

/**
 * Build import only. Keep WP delimiters for theme filters and asset enqueueing.
 * Editor imports always use the original document.postContent.
 *
 * @param {object} document Parsed document snapshot
 * @param {{
 *   blocks?: Map<string, object>,
 *   onWarning?: (warning: { kind: string, blockName: string, path: string, line: number|null, message: string }) => void,
 *   documentPath?: string,
 * }} [options]
 */
export function buildPostContent(document, options = {}) {
  const { blocks = null, onWarning = null, documentPath } = options ?? {};
  const sourcePath = documentPath ?? document.path ?? '<document>';
  const seenWarnings = new Set();
  let group = 0;

  function emitWarning(kind, blockName, node, buildMessage) {
    if (!onWarning) return;
    const dedupKey = `${blockName}\0${kind}`;
    if (seenWarnings.has(dedupKey)) return;
    seenWarnings.add(dedupKey);
    const line = lineAt(document.source, node.start);
    const location = formatLocation(sourcePath, line);
    onWarning({ kind, blockName, path: sourcePath, line, message: buildMessage(location) });
  }

  function render(node, panel = '') {
    const { attrs, children, name } = node;
    const plugin = blocks?.get(name) ?? null;
    const isMappedLocal = Boolean(plugin && !plugin.builtin && plugin.mapping && plugin.renderPlan);

    // A markup fallback can carry an author's own static wrapper.
    if (node.kind === 'block' && node.parts.some((part) => part.trim())) {
      if (isMappedLocal) {
        emitWarning('saved-wrapper', name, node, (location) =>
          formatBlockRenderWarning('saved-wrapper', plugin, name, location).buildMessage,
        );
      }
      return markup(
        node,
        children.map((child) => render(child)),
      );
    }

    const body = () => children.map((child) => render(child)).join('\n\n');
    let html;
    switch (name) {
      case 'gutendocs/code':
        html = code(attrs);
        break;
      case 'gutendocs/tabs':
        html = tabs(children, group++, render);
        break;
      case 'gutendocs/tab':
        html = `<div class="wp-block-gutendocs-tab gd-tabs__panel"${panel}>${body()}</div>`;
        break;
      case 'gutendocs/callout': {
        const tone = string(attrs.tone) || 'note';
        const title = string(attrs.title) || tone[0].toUpperCase() + tone.slice(1);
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
        html =
          `<span class="wp-block-gutendocs-since"><span>${escape(string(attrs.version))}</span></span>` +
          body();
        break;
      default: {
        if (!isMappedLocal) {
          return markup(
            node,
            children.map((child) => render(child)),
          );
        }
        const validation = plugin.resolveAttributes(attrs);
        if (!validation.ok) {
          const line = lineAt(document.source, node.start);
          const location = formatLocation(sourcePath, line);
          const prefix =
            validation.kind === 'missing-required'
              ? `missing required attribute "${validation.key}"`
              : validation.kind === 'unknown'
                ? `unknown attribute "${validation.key}"`
                : `invalid attribute "${validation.key}"`;
          throw new BuildError(
            `${location}: ${prefix} on block "${name}": ${validation.reason}`,
            {
              stage: 'build',
              path: sourcePath,
              hint: validation.hint,
            },
          );
        }
        if (!plugin.renderPlan.explicitRender) {
          emitWarning('default-render', name, node, (location) =>
            formatBlockRenderWarning('default-render', plugin, name, location).buildMessage,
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
