(() => {
  'use strict';

  document.addEventListener('click', (event) => {
    const btn = event.target.closest('.gd-install__command');
    const code = btn?.querySelector('code');
    const status = btn?.closest('.gd-install')?.querySelector('.gd-install__status');
    if (code && status && window.gdCopy) window.gdCopy(code, status, 'Select and copy the command.');
  });
})();
