(() => {
  const MOBILE_RE =
    /iphone|ipad|ipod|android|mobile|cros|chrome\s*os|freebsd|openbsd|netbsd|sunos|blackberry|windows\s+phone|iemobile|opera\s+mini/i;

  function addClass(element, token) {
    const current = element.getAttribute('class') || '';
    const tokens = current.split(/\s+/).filter(Boolean);
    if (tokens.includes(token)) return;
    tokens.push(token);
    element.setAttribute('class', tokens.join(' '));
  }

  function classifyUaDataPlatform(value) {
    const text = String(value || '').trim();
    if (!text) return null;
    if (/^mac\s*os(\s*x)?$/i.test(text)) return 'macos';
    if (/^windows$/i.test(text)) return 'windows';
    if (/^linux$/i.test(text)) return 'linux';
    return 'other';
  }

  function classifyPlatform(value) {
    const text = String(value || '').trim();
    if (!text) return null;
    if (/^mac/i.test(text)) return 'macos';
    if (/^win/i.test(text)) return 'windows';
    if (/^linux/i.test(text)) return 'linux';
    return 'other';
  }

  function classifyUserAgent(value) {
    const text = String(value || '').trim();
    if (!text) return null;
    const hasMac = /macintosh|mac\s+os\s+x/i.test(text);
    const hasWin = /windows|win64|win32|wow64/i.test(text);
    const hasLinux = /\blinux\b/i.test(text);
    const matches = [];
    if (hasMac) matches.push('macos');
    if (hasWin) matches.push('windows');
    if (hasLinux) matches.push('linux');
    if (matches.length > 1) return 'ambiguous';
    if (matches.length === 1) return matches[0];
    return null;
  }

  function detectDesktopOs() {
    const nav = typeof navigator !== 'undefined' && navigator ? navigator : null;
    if (!nav) return null;

    const uaData = nav.userAgentData && typeof nav.userAgentData === 'object' ? nav.userAgentData : null;
    if (uaData && uaData.mobile === true) return null;

    const ua = typeof nav.userAgent === 'string' ? nav.userAgent : '';
    const platform = typeof nav.platform === 'string' ? nav.platform : '';
    const uaDataPlatform = uaData && typeof uaData.platform === 'string' ? uaData.platform : '';

    if (MOBILE_RE.test(ua) || MOBILE_RE.test(platform) || MOBILE_RE.test(uaDataPlatform)) {
      return null;
    }

    // Desktop-mode iPadOS reports MacIntel with multi-touch points.
    if (/^macintel$/i.test(platform.trim()) && Number(nav.maxTouchPoints) > 1) {
      return null;
    }

    const votes = [
      classifyUaDataPlatform(uaDataPlatform),
      classifyPlatform(platform),
      classifyUserAgent(ua),
    ].filter((vote) => vote !== null);

    if (!votes.length) return null;
    if (votes.includes('other') || votes.includes('ambiguous')) return null;

    const unique = new Set(votes);
    if (unique.size !== 1) return null;
    return votes[0];
  }

  function fallbackCopy(text) {
    if (!document.body || typeof document.execCommand !== 'function') return false;
    const prev = document.activeElement;
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.setAttribute('aria-hidden', 'true');
    if (area.style) {
      Object.assign(area.style, { position: 'fixed', top: '0', left: '-9999px', opacity: '0' });
    }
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
    const clip = typeof navigator !== 'undefined' && navigator ? navigator.clipboard : null;
    if (clip && typeof clip.writeText === 'function') {
      try {
        await clip.writeText(text);
        return true;
      } catch {
        return fallbackCopy(text);
      }
    }
    return fallbackCopy(text);
  }

  function bindCopyControls(section) {
    const blocks = section.querySelectorAll('[data-gd-code]');
    for (const block of blocks) {
      const button = block.querySelector('[data-gd-copy]');
      const code =
        block.querySelector('.gd-code__body') ||
        block.querySelector('pre > code') ||
        block.querySelector('code');
      const status = block.querySelector('.gd-code__status') || block.querySelector('[role="status"]');
      if (!button || !code || !status) continue;
      if (button.getAttribute('data-gd-copy-bound') === 'true') continue;
      button.setAttribute('data-gd-copy-bound', 'true');

      let timer;
      const runCopy = async () => {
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
        if (typeof clearTimeout === 'function') clearTimeout(timer);
        if (typeof setTimeout === 'function') {
          timer = setTimeout(() => {
            button.textContent = 'Copy';
            button.removeAttribute('data-copied');
            button.removeAttribute('data-copy-error');
            status.textContent = '';
          }, 2000);
        }
      };

      button.addEventListener('click', runCopy);
      button.addEventListener('keydown', (event) => {
        if (!event || event.repeat) return;
        if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
          event.preventDefault?.();
          return runCopy();
        }
      });
    }
  }

  function markSuggested(section) {
    section.setAttribute('data-gd-suggested', 'true');
    addClass(section, 'gd-install-option--suggested');
    if (section.querySelector('[data-gd-suggested-badge]')) return;
    const badge = document.createElement('span');
    badge.setAttribute('class', 'gd-install-option__badge');
    badge.setAttribute('data-gd-suggested-badge', 'true');
    badge.setAttribute('data-pagefind-ignore', '');
    badge.textContent = 'Suggested';
    const heading = section.querySelector('h3');
    const target = heading || section;
    if (heading && typeof document.createTextNode === 'function') {
      heading.appendChild(document.createTextNode(' '));
    }
    target.appendChild(badge);
  }

  function isIgnorableBetweenOptions(node) {
    if (!node) return false;
    if (node.nodeType === 8 || node.nodeName === '#comment') return true;
    return Boolean((node.nodeType === 3 || node.nodeName === '#text') && !String(node.textContent || node.value || '').trim());
  }

  function areAdjacentInstallOptions(prev, next) {
    if (!prev || !next || !prev.parentNode || prev.parentNode !== next.parentNode) return false;
    if ('nextSibling' in prev) {
      let cur = prev.nextSibling;
      while (cur && cur !== next) {
        if (!isIgnorableBetweenOptions(cur)) return false;
        cur = cur.nextSibling;
      }
      return cur === next;
    }
    const siblings = prev.parentNode.children || prev.parentNode.childNodes;
    if (!Array.isArray(siblings)) return true;
    const idxA = siblings.indexOf(prev);
    const idxB = siblings.indexOf(next);
    if (idxA < 0 || idxB <= idxA) return false;
    for (let i = idxA + 1; i < idxB; i++) {
      if (!isIgnorableBetweenOptions(siblings[i])) return false;
    }
    return true;
  }

  function groupInstallOptions(sections) {
    const groups = [];
    for (const section of sections) {
      const current = groups[groups.length - 1];
      if (current && areAdjacentInstallOptions(current[current.length - 1], section)) {
        current.push(section);
      } else {
        groups.push([section]);
      }
    }
    return groups;
  }

  function upgradeGroupToTabs(group, groupIndex, suggestedOs) {
    const first = group[0];
    const parent = first.parentNode;
    if (!parent) return;

    const tablist = document.createElement('div');
    tablist.setAttribute('class', 'gd-install-tabs__list');
    tablist.setAttribute('role', 'tablist');
    tablist.setAttribute('aria-label', 'Operating system');
    tablist.setAttribute('data-gd-install-tablist', 'true');
    tablist.setAttribute('data-pagefind-ignore', '');

    const tabs = [];
    let initialIndex = 0;

    for (let i = 0; i < group.length; i++) {
      const section = group[i];
      const os = section.getAttribute('data-os') || 'os-' + i;
      const safeOs =
        String(os)
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, '-')
          .replace(/^-+|-+$/g, '') || 'option';
      const heading = section.querySelector('h3');
      const label = (heading && heading.textContent ? heading.textContent.trim() : '') || os;
      const tabId = 'gd-install-tab-' + groupIndex + '-' + i + '-' + safeOs;
      const panelId = 'gd-install-panel-' + groupIndex + '-' + i + '-' + safeOs;

      const tab = document.createElement('button');
      tab.setAttribute('type', 'button');
      tab.setAttribute('class', 'gd-install-tabs__tab');
      tab.setAttribute('role', 'tab');
      tab.setAttribute('id', tabId);
      tab.setAttribute('aria-controls', panelId);
      tab.setAttribute('aria-selected', 'false');
      tab.setAttribute('tabindex', '-1');
      tab.setAttribute('data-os', os);
      tab.setAttribute('data-gd-install-tab', os);
      tab.textContent = label;

      if (suggestedOs && os === suggestedOs) {
        initialIndex = i;
        tab.setAttribute('data-gd-suggested', 'true');
        markSuggested(section);
      }

      section.setAttribute('role', 'tabpanel');
      section.setAttribute('id', panelId);
      section.setAttribute('aria-labelledby', tabId);
      section.setAttribute('tabindex', '0');
      section.setAttribute('data-gd-install-tabs', 'true');
      addClass(section, 'gd-install-option--panel');

      tablist.appendChild(tab);
      tabs.push(tab);
    }

    if (typeof parent.insertBefore === 'function') {
      parent.insertBefore(tablist, first);
    } else if (typeof parent.appendChild === 'function') {
      parent.appendChild(tablist);
    }

    function activate(nextIndex, moveFocus) {
      for (let i = 0; i < group.length; i++) {
        const isActive = i === nextIndex;
        tabs[i].setAttribute('aria-selected', isActive ? 'true' : 'false');
        tabs[i].setAttribute('tabindex', isActive ? '0' : '-1');
        group[i].hidden = !isActive;
        if (isActive) {
          group[i].removeAttribute('hidden');
        } else {
          group[i].setAttribute('hidden', '');
        }
      }
      if (moveFocus) {
        tabs[nextIndex].focus?.();
      }
    }

    const handledEvents = typeof WeakSet === 'function' ? new WeakSet() : null;

    function markHandled(event) {
      if (!event || typeof event !== 'object' || !handledEvents) return true;
      if (handledEvents.has(event)) return false;
      handledEvents.add(event);
      return true;
    }

    function handleKeydown(currentIndex, event) {
      if (!event || typeof event.key !== 'string') return;
      if (!markHandled(event)) return;
      const dir =
        typeof window !== 'undefined' && window && typeof window.getComputedStyle === 'function'
          ? window.getComputedStyle(tablist)?.direction
          : 'ltr';
      const step = dir === 'rtl' ? -1 : 1;
      const moves = {
        ArrowRight: currentIndex + step,
        ArrowLeft: currentIndex - step,
        Home: 0,
        End: tabs.length - 1,
      };
      if (!Object.hasOwn(moves, event.key)) return;
      event.preventDefault?.();
      const targetIndex = (moves[event.key] + tabs.length) % tabs.length;
      activate(targetIndex, true);
    }

    for (let i = 0; i < tabs.length; i++) {
      const idx = i;
      tabs[idx].addEventListener('click', (event) => {
        if (!markHandled(event)) return;
        activate(idx, false);
      });
      tabs[idx].addEventListener('keydown', (event) => {
        handleKeydown(idx, event);
      });
    }

    tablist.addEventListener('click', (event) => {
      if (!markHandled(event)) return;
      const target = event?.target?.closest ? event.target.closest('[role="tab"]') : event?.target;
      const idx = tabs.indexOf(target);
      if (idx >= 0) activate(idx, false);
    });

    tablist.addEventListener('keydown', (event) => {
      const target = event?.target?.closest ? event.target.closest('[role="tab"]') : event?.target;
      const idx = tabs.indexOf(target);
      if (idx >= 0) handleKeydown(idx, event);
    });

    // Select confident desktop OS match (or first tab) without stealing focus.
    activate(initialIndex, false);
  }

  function init() {
    const sections = [...document.querySelectorAll('.gd-install-option')];
    if (!sections.length) return;
    const suggestedOs = detectDesktopOs();
    const unupgraded = [];
    for (const section of sections) {
      section.setAttribute('data-gd-install-js', 'true');
      addClass(section, 'gd-install-option--enhanced');
      bindCopyControls(section);
      if (section.getAttribute('data-gd-install-tabs') !== 'true') {
        unupgraded.push(section);
      }
    }
    if (!unupgraded.length) return;
    const groups = groupInstallOptions(unupgraded);
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i];
      if (group.length >= 2) {
        upgradeGroupToTabs(group, i, suggestedOs);
      } else if (suggestedOs && group[0].getAttribute('data-os') === suggestedOs) {
        markSuggested(group[0]);
      }
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
