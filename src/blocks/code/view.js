(() => {
  function fallbackCopy(text) {
    if (!document.body || typeof document.execCommand !== 'function') return false;
    const prev = document.activeElement;
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.setAttribute('aria-hidden', 'true');
    Object.assign(area.style, { position: 'fixed', top: '0', left: '-9999px', opacity: '0' });
    document.body.appendChild(area);
    try {
      area.focus?.();
      area.select?.();
      area.setSelectionRange?.(0, text.length);
      return Boolean(document.execCommand('copy'));
    } catch {
      return false;
    } finally {
      area.parentNode?.removeChild(area);
      prev?.focus?.();
    }
  }

  async function copyText(text) {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return fallbackCopy(text);
      }
    }
    return fallbackCopy(text);
  }

  const boundButtons = new WeakSet();

  function preserveEndScroll(el, fn) {
    const wasAtEnd = Boolean(
      el &&
        el.scrollWidth > el.clientWidth &&
        Math.abs(el.scrollLeft + el.clientWidth - el.scrollWidth) <= 2,
    );
    fn();
    if (wasAtEnd) {
      el.scrollLeft = Math.max(0, el.scrollWidth - el.clientWidth);
    }
  }

  function bindCopyButton(button, code, status, scrollContainer = null) {
    if (!button || !code || !status || boundButtons.has(button)) return;
    if (
      typeof button.getAttribute === 'function' &&
      button.getAttribute('data-gd-copy-bound') === 'true'
    ) {
      return;
    }
    boundButtons.add(button);
    if (typeof button.setAttribute === 'function') {
      button.setAttribute('data-gd-copy-bound', 'true');
    }
    let timer;
    button.addEventListener('click', async () => {
      status.textContent = '';
      const ok = await copyText(code.textContent);
      preserveEndScroll(scrollContainer, () => {
        if (ok) {
          button.textContent = 'Copied!';
          button.setAttribute('data-copied', 'true');
          button.removeAttribute('data-copy-error');
          status.textContent = 'Copied to clipboard.';
        } else {
          button.textContent = 'Copy failed';
          button.removeAttribute('data-copied');
          button.setAttribute('data-copy-error', 'true');
          status.textContent = 'Copy failed.';
        }
      });
      clearTimeout(timer);
      timer = setTimeout(() => {
        preserveEndScroll(scrollContainer, () => {
          button.textContent = 'Copy';
          button.removeAttribute('data-copied');
          button.removeAttribute('data-copy-error');
          status.textContent = '';
        });
      }, 2000);
    });
  }

  function getDirectCodeChild(pre) {
    const list = pre.children || pre.childNodes || [];
    for (let i = 0; i < list.length; i += 1) {
      const child = list[i];
      if (child && typeof child.tagName === 'string' && child.tagName.toLowerCase() === 'code') {
        return child;
      }
    }
    return null;
  }

  function enhancePlainCodeBlocks() {
    if (typeof document.createElement !== 'function') return;
    for (const pre of document.querySelectorAll('.gd-prose pre.wp-block-code')) {
      if (typeof pre.closest === 'function' && pre.closest('[data-gd-code]')) continue;
      if (typeof pre.hasAttribute === 'function' && pre.hasAttribute('data-gd-plain-code')) continue;
      const code = getDirectCodeChild(pre);
      if (!code || !String(code.textContent || '').trim()) continue;
      const parent = pre.parentNode;
      if (!parent || typeof parent.insertBefore !== 'function') continue;

      const wrapper = document.createElement('div');
      wrapper.setAttribute('class', 'gd-plain-code');
      wrapper.className = 'gd-plain-code';

      const actions = document.createElement('div');
      actions.setAttribute('class', 'gd-plain-code__actions');
      actions.className = 'gd-plain-code__actions';
      actions.setAttribute('data-pagefind-ignore', '');

      const button = document.createElement('button');
      button.setAttribute('type', 'button');
      button.type = 'button';
      button.setAttribute('class', 'gd-plain-code__copy');
      button.className = 'gd-plain-code__copy';
      button.setAttribute('data-gd-copy', '');
      button.setAttribute('aria-label', 'Copy code');
      button.setAttribute('data-pagefind-ignore', '');
      button.textContent = 'Copy';

      const status = document.createElement('span');
      status.setAttribute('class', 'gd-code__status gd-sr-only');
      status.className = 'gd-code__status gd-sr-only';
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      status.setAttribute('aria-atomic', 'true');
      status.setAttribute('data-pagefind-ignore', '');

      actions.appendChild(button);
      actions.appendChild(status);

      pre.setAttribute('data-gd-plain-code', '');
      if (typeof pre.hasAttribute !== 'function' || !pre.hasAttribute('tabindex')) {
        pre.setAttribute('tabindex', '0');
      }

      parent.insertBefore(wrapper, pre);
      wrapper.appendChild(pre);
      wrapper.appendChild(actions);

      bindCopyButton(button, code, status, pre);
    }
  }

  function init() {
    for (const block of document.querySelectorAll('[data-gd-code]')) {
      const button = block.querySelector('[data-gd-copy]');
      const code = block.querySelector('pre > code');
      const status = block.querySelector('.gd-code__status');
      bindCopyButton(button, code, status);
    }
    enhancePlainCodeBlocks();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
