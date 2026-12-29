(() => {
  'use strict';

  document.addEventListener('click', (event) => {
    const root = event.target.closest('.gd-terminal-session__copy')?.closest('.gd-terminal-session');
    const code = root?.querySelector('.gd-terminal-session__code');
    const status = root?.querySelector('.gd-terminal-session__status');
    if (code && status && window.gdCopy) window.gdCopy(code, status);
  });
})();
