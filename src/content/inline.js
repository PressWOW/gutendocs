export const TOOLTIP_ICONS = new Set(['info', 'help', 'warning', 'tip']);

export const CANONICAL_TOOLTIP_RE =
  /<span data-gd-tip="([^"]+)" data-gd-icon="(info|help|warning|tip)" class="gd-tooltip"><\/span>/g;

function decodeCanonicalTip(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const value = decodeURIComponent(raw);
    return /[\r\n]/.test(value) || !value.trim() || raw !== encodeURIComponent(value) ? null : value;
  } catch {
    return null;
  }
}

export const renderTooltipHtml = (text, icon = 'info') =>
  `<span data-gd-tip="${encodeURIComponent(text)}" data-gd-icon="${TOOLTIP_ICONS.has(icon) ? icon : 'info'}" class="gd-tooltip"></span>`;

export function formatTooltipMarkdown(text, icon = 'info', { inTable = false } = {}) {
  const escaped = text.replace(/[\\\]]/g, '\\$&');
  const body = inTable ? escaped.replaceAll('|', '\\|') : escaped;
  return icon === 'info' ? `:tooltip[${body}]` : `:tooltip[${body}]{icon=${icon}}`;
}

export function parseTooltipElement(el) {
  if (el?.tagName !== 'span' || el.childNodes?.length || el.attrs?.length !== 3) return null;
  const [a0, a1, a2] = el.attrs;
  if (a0.name !== 'data-gd-tip' || a1.name !== 'data-gd-icon' || a2.name !== 'class') return null;
  if (a2.value !== 'gd-tooltip' || !TOOLTIP_ICONS.has(a1.value)) return null;
  const text = decodeCanonicalTip(a0.value);
  return text !== null ? { text, icon: a1.value } : null;
}

export function projectTooltipMarkers(html, inTable = false, unescape = (value) => value) {
  if (!html.includes('gd-tooltip')) return unescape(html);
  let out = '';
  let last = 0;
  for (const m of html.matchAll(CANONICAL_TOOLTIP_RE)) {
    const text = decodeCanonicalTip(m[1]);
    out += unescape(html.slice(last, m.index));
    out += text !== null ? formatTooltipMarkdown(text, m[2], { inTable }) : unescape(m[0]);
    last = m.index + m[0].length;
  }
  return out + unescape(html.slice(last));
}

function tokenizeTooltip(effects, ok, nok) {
  let nonSpace = false;
  let escaped = false;
  let icon = '';

  const literal = (str, token, next) => {
    let i = 0;
    return function step(code) {
      if (code !== str.charCodeAt(i)) return nok(code);
      effects.consume(code);
      if (++i < str.length) return step;
      effects.enter(token);
      return next;
    };
  };

  function text(code) {
    if (code === null || code <= -3) return nok(code);
    if (!escaped && code === 92) {
      escaped = true;
      effects.consume(code);
      return text;
    }
    if (!escaped && code === 93) {
      if (!nonSpace) return nok(code);
      effects.exit('gdTooltipText');
      effects.consume(code);
      return afterClose;
    }
    if (!nonSpace && (escaped || (code > 32 && (code < 128 || !/\s/.test(String.fromCodePoint(code)))))) {
      nonSpace = true;
    }
    escaped = false;
    effects.consume(code);
    return text;
  }

  function afterClose(code) {
    if (code !== 123) {
      effects.exit('gdTooltip');
      return ok(code);
    }
    return literal('{icon=', 'gdTooltipIcon', iconValue)(code);
  }

  function iconValue(code) {
    if (code === 125) {
      if (!TOOLTIP_ICONS.has(icon)) return nok(code);
      effects.exit('gdTooltipIcon');
      effects.consume(code);
      effects.exit('gdTooltip');
      return ok;
    }
    if (code !== null && code >= 97 && code <= 122 && icon.length < 7) {
      icon += String.fromCharCode(code);
      effects.consume(code);
      return iconValue;
    }
    return nok(code);
  }

  return (code) => {
    effects.enter('gdTooltip');
    return literal(':tooltip[', 'gdTooltipText', text)(code);
  };
}

export const inlineSyntax = () => ({ text: { 58: { name: 'gdTooltip', tokenize: tokenizeTooltip } } });

export const inlineFromMarkdown = () => ({
  enter: {
    gdTooltip(token) {
      this.enter({ type: 'gdTooltip', value: '', tip: '', icon: 'info' }, token);
    },
  },
  exit: {
    gdTooltipText(token) {
      this.stack.at(-1).tip = this.sliceSerialize(token).replace(/\\([\\\]|])/g, '$1');
    },
    gdTooltipIcon(token) {
      this.stack.at(-1).icon = this.sliceSerialize(token);
    },
    gdTooltip(token) {
      this.stack.at(-1).value = this.sliceSerialize(token);
      this.exit(token);
    },
  },
});
