/**
 * Gutendocs Inline Tooltips - Frontend Accessible Tooltip Runtime (CC0-1.0)
 */
(() => {
  'use strict';

  const LABELS = { info: 'More information', help: 'Help', warning: 'Warning', tip: 'Tip' };
  const MARGIN = 8;
  const GAP = 6;
  let active = null;
  let idSeq = 0;

  const setAttrs = (el, map) => {
    Object.entries(map).forEach(([k, v]) => el.setAttribute(k, v));
    return el;
  };

  function place(trigger, bubble) {
    const r = trigger.getClientRects?.()[0] || trigger.getBoundingClientRect();
    const b = bubble.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const below = r.top - b.height - GAP < MARGIN && (r.bottom + GAP + b.height <= vh - MARGIN || vh - r.bottom > r.top);
    const top = below
      ? Math.min(r.bottom + GAP, Math.max(MARGIN, vh - b.height - MARGIN))
      : Math.max(MARGIN, r.top - b.height - GAP);
    const left = Math.max(MARGIN, Math.min(r.left + r.width / 2 - b.width / 2, vw - b.width - MARGIN));
    bubble.dataset.placement = below ? 'bottom' : 'top';
    bubble.style.left = `${Math.round(left)}px`;
    bubble.style.top = `${Math.round(top)}px`;
  }

  function hide() {
    if (!active) return;
    active.bubble.hidden = true;
    delete active.trigger.dataset.gdOpen;
    active = null;
  }

  function show(trigger, pinned = false) {
    const bubble = document.getElementById(trigger.getAttribute('aria-describedby') || '');
    if (!bubble) return;
    if (active && active.trigger !== trigger) hide();
    bubble.hidden = false;
    trigger.dataset.gdOpen = 'true';
    place(trigger, bubble);
    active = { trigger, bubble, pinned: pinned || Boolean(active?.trigger === trigger && active.pinned) };
  }

  function init() {
    const markers = document.querySelectorAll('span.gd-tooltip[data-gd-tip]');
    const bubbles = document.createDocumentFragment();
    for (const marker of markers) {
      if (marker.closest('a')) continue;
      let text = '';
      try {
        text = decodeURIComponent(marker.getAttribute('data-gd-tip') || '');
      } catch {
        continue;
      }
      if (/[\r\n]/.test(text) || !text.trim()) continue;
      const rawIcon = marker.getAttribute('data-gd-icon');
      const icon = Object.hasOwn(LABELS, rawIcon) ? rawIcon : 'info';
      let id;
      do id = `gd-tooltip-${++idSeq}`;
      while (document.getElementById(id));

      const trigger = setAttrs(Object.assign(document.createElement('button'), { type: 'button', className: 'gd-tooltip' }), {
        'data-gd-icon': icon, 'data-gd-trigger': 'toggle', 'data-pagefind-ignore': '', 'aria-label': LABELS[icon], 'aria-describedby': id,
      });
      const bubble = setAttrs(Object.assign(document.createElement('span'), { id, className: 'gd-tooltip-bubble', hidden: true, textContent: text }), {
        role: 'tooltip', 'data-pagefind-ignore': '',
      });
      marker.replaceWith(trigger);
      bubbles.appendChild(bubble);
    }
    if (bubbles.childNodes.length) document.body.appendChild(bubbles);
    if (!document.querySelector('[data-gd-trigger]')) return;

    const onEnter = (e) => {
      if (e.pointerType === 'touch') return;
      const trigger =
        e.target.closest?.('[data-gd-trigger]') ||
        (e.type === 'focusin' && e.target.tagName === 'A' ? e.target.querySelector?.('[data-gd-trigger]') : null);
      if (trigger) show(trigger);
    };
    const onLeave = (e) => {
      if (e.pointerType === 'touch' || !active) return;
      const to = e.relatedTarget;
      if (e.type === 'focusout') {
        if ((active.trigger.contains(e.target) || e.target.contains?.(active.trigger)) && (!to || !active.trigger.contains(to))) hide();
        return;
      }
      if (active.pinned || active.trigger.contains(document.activeElement)) return;
      if (!active.trigger.contains(e.target) && !active.bubble.contains(e.target)) return;
      if (!to || (!active.trigger.contains(to) && !active.bubble.contains(to))) hide();
    };
    document.addEventListener('pointerover', onEnter);
    document.addEventListener('focusin', onEnter);
    document.addEventListener('pointerout', onLeave);
    document.addEventListener('focusout', onLeave);
    document.addEventListener('keydown', (e) => e.key === 'Escape' && active && hide());
    document.addEventListener('pointerdown', (e) => {
      if (active && !active.trigger.contains(e.target) && !active.bubble.contains(e.target)) hide();
    }, true);
    document.addEventListener('click', (e) => {
      const trigger = e.target.closest?.('[data-gd-trigger="toggle"]');
      if (!trigger) return;
      if (active && active.trigger === trigger && (active.pinned || e.detail === 0)) hide();
      else show(trigger, true);
    });
    window.addEventListener('blur', hide);
    const reposition = () => active && (active.trigger.isConnected ? place(active.trigger, active.bubble) : hide());
    window.addEventListener('resize', reposition, { passive: true });
    window.addEventListener('scroll', reposition, { capture: true, passive: true });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
