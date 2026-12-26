export function readQuotedCssValue(cssText, startIndex, quote) {
  let j = startIndex + 1;
  let value = '';
  while (j < cssText.length && cssText[j] !== quote) {
    if (cssText[j] === '\\' && j + 1 < cssText.length) {
      value += cssText[j + 1];
      j += 2;
    } else {
      value += cssText[j];
      j += 1;
    }
  }
  return { value, endIndex: j };
}

export function scanCssReferences(cssText) {
  const refs = [];
  const len = cssText.length;

  for (let i = 0; i < len; ) {
    const ch = cssText[i];
    if (ch === '/' && cssText[i + 1] === '*') {
      const end = cssText.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }

    if (ch === '@' && cssText.slice(i, i + 7).toLowerCase() === '@import' && /[\s"']/.test(cssText[i + 7] ?? '')) {
      let j = i + 7;
      while (j < len && /\s/.test(cssText[j])) j += 1;
      if (cssText[j] === '"' || cssText[j] === "'") {
        const quote = cssText[j];
        const start = j;
        const { value, endIndex } = readQuotedCssValue(cssText, j, quote);
        if (endIndex < len && cssText[endIndex] === quote) {
          refs.push({ kind: 'import', start, end: endIndex + 1, rawUrl: value.trim(), quote });
          i = endIndex + 1;
          continue;
        }
      }
    }

    if (ch === '"' || ch === "'") {
      const { endIndex } = readQuotedCssValue(cssText, i, ch);
      i = endIndex + 1;
      continue;
    }

    const isUrlCall =
      (ch === 'u' || ch === 'U') &&
      cssText.slice(i, i + 4).toLowerCase() === 'url(' &&
      (i === 0 || !/[a-z0-9_-]/i.test(cssText[i - 1]));

    if (isUrlCall) {
      const start = i;
      let j = i + 4;
      let quote = '';
      let value = '';
      while (j < len && /\s/.test(cssText[j])) j += 1;

      if (cssText[j] === '"' || cssText[j] === "'") {
        quote = cssText[j];
        const parsed = readQuotedCssValue(cssText, j, quote);
        value = parsed.value;
        j = parsed.endIndex;
        if (j < len && cssText[j] === quote) j += 1;
        while (j < len && /\s/.test(cssText[j])) j += 1;
      } else {
        while (j < len && cssText[j] !== ')') {
          if (cssText[j] === '\\' && j + 1 < len) {
            value += cssText[j + 1];
            j += 2;
          } else {
            value += cssText[j];
            j += 1;
          }
        }
      }

      if (j < len && cssText[j] === ')') {
        refs.push({ kind: 'url', start, end: j + 1, rawUrl: value.trim(), quote });
        i = j + 1;
        continue;
      }
    }

    i += 1;
  }

  return refs;
}
