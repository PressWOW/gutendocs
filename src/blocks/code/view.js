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

  function init() {
    for (const block of document.querySelectorAll('[data-gd-code]')) {
      const button = block.querySelector('[data-gd-copy]');
      const code = block.querySelector('pre > code');
      const status = block.querySelector('.gd-code__status');
      if (!button || !code || !status) continue;
      let timer;
      button.addEventListener('click', async () => {
        status.textContent = '';
        const ok = await copyText(code.textContent);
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
        clearTimeout(timer);
        timer = setTimeout(() => {
          button.textContent = 'Copy';
          button.removeAttribute('data-copied');
          button.removeAttribute('data-copy-error');
          status.textContent = '';
        }, 2000);
      });
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
