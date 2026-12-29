(() => {
  'use strict';

  const UNIX_CMD = 'curl -fsSL https://gutendocs.com/install.sh | bash';
  const WIN_CMD =
    'npm install -g --allow-remote=root https://codeload.github.com/PressWOW/gutendocs/tar.gz/refs/heads/main';

  function init() {
    const boxes = Array.from(document.querySelectorAll('.gd-install'));
    if (!boxes.length) return;

    const system = navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '';
    const current = /^win|windows/i.test(system) ? 'Windows' : /linux|android/i.test(system) ? 'Linux' : 'macOS';

    function selectPlatform(os) {
      const command = os === 'Windows' ? WIN_CMD : UNIX_CMD;
      for (const box of boxes) {
        box.querySelectorAll('.gd-install__platforms button[data-gd-os]').forEach((btn) => {
          btn.setAttribute('aria-pressed', String(btn.dataset.gdOs === os));
        });
        const code = box.querySelector('.gd-install__command code');
        if (code) {
          code.textContent = command;
          if (command.startsWith('curl') && code.firstChild) {
            code.firstChild.splitText(command.indexOf('install.sh')).before(document.createElement('wbr'));
          }
        }
        const status = box.querySelector('.gd-install__status');
        if (status) status.textContent = '';
        const cmdBtn = box.querySelector('.gd-install__command');
        if (cmdBtn) cmdBtn.setAttribute('aria-label', `Copy install command for ${os}`);
      }
    }

    if (current !== 'macOS') {
      for (const box of boxes) {
        const group = box.querySelector('.gd-install__platforms');
        const activeBtn = group?.querySelector(`button[data-gd-os="${current}"]`);
        if (activeBtn) group.prepend(activeBtn);
      }
    }

    document.addEventListener('click', (event) => {
      const osBtn = event.target.closest('.gd-install__platforms button[data-gd-os]');
      if (osBtn) {
        selectPlatform(osBtn.dataset.gdOs);
        return;
      }
      const cmdBtn = event.target.closest('.gd-install__command');
      if (cmdBtn) {
        const box = cmdBtn.closest('.gd-install');
        const code = cmdBtn.querySelector('code');
        const status = box?.querySelector('.gd-install__status');
        if (code && status && window.gdCopy) window.gdCopy(code, status, 'Select and copy the command.');
      }
    });

    selectPlatform(current);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
