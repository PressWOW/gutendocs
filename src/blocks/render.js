import { attribute, escape, markup } from '../content/blocks.js';

const string = (value) => (typeof value === 'string' ? value : '');

function code(attrs) {
  const language = string(attrs.language).trim();
  const title = string(attrs.title).trim();
  const token = language.toLowerCase().replace(/[^a-z0-9_-]+/g, '');
  const label = title ? 'Copy code from ' + title : 'Copy code';
  return `<div class="wp-block-gutendocs-code gd-code" data-gd-code${language ? ' data-language="' + attribute(language) + '"' : ''}>
<div class="gd-code__header">
${title ? '<span class="gd-code__title">' + escape(title) + '</span>' : ''}
<div class="gd-code__actions">
${language ? '<span class="gd-code__lang">' + escape(language) + '</span>' : ''}
<button type="button" class="gd-code__copy" data-gd-copy aria-label="${attribute(label)}">Copy</button>
</div>
<span class="gd-code__status gd-sr-only" role="status" aria-live="polite" aria-atomic="true"></span>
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
 */
export function buildPostContent(document) {
  let group = 0;
  function render(node, panel = '') {
    const { attrs, children, name } = node;
    // A markup fallback can carry an author's own static wrapper.
    if (node.kind === 'block' && node.parts.some((part) => part.trim())) {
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
        html = `<aside class="wp-block-gutendocs-callout" data-tone="${attribute(tone)}"><strong>${escape(title)}</strong>${body()}</aside>`;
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
      default:
        return markup(
          node,
          children.map((child) => render(child)),
        );
    }
    return markup({ ...node, parts: [html], single: false }, []);
  }
  return document.tree.children.map((child) => render(child)).join('\n\n');
}
