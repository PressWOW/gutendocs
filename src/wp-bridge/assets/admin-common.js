/**
 * Gutendocs Bridge - Shared Admin Script Helpers
 *
 * License: CC0-1.0
 * SPDX-License-Identifier: CC0-1.0
 */
/* global wp */
(() => {
  'use strict';

  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
  const sel = (store) => wp?.data?.select?.(store);
  const disp = (store) => wp?.data?.dispatch?.(store);
  const notify = (kind, message, opts) => disp('core/notices')?.[`create${kind}Notice`]?.(message, opts);
  const removeNotice = (id) => disp('core/notices')?.removeNotice?.(id);

  function normalizeRestRoute(raw) {
    if (!raw) return '';
    let route = raw.split('?')[0];
    try {
      const parsed = new URL(raw, window.location.origin);
      const restRoute = parsed.searchParams.get('rest_route');
      const idx = parsed.pathname.indexOf('/wp-json');
      route = restRoute ? restRoute.split('?')[0] : idx >= 0 ? parsed.pathname.slice(idx + 8) : parsed.pathname;
    } catch {
      // keep raw path
    }
    return route.replace(/\/+$/, '');
  }

  async function fetchFsSeq(url) {
    if (!url || typeof window.fetch !== 'function') return null;
    try {
      const res = await window.fetch(url, { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) return null;
      const data = await res.json();
      return typeof data?.seq === 'number' ? data.seq : null;
    } catch {
      return null;
    }
  }

  function createPoller({ baseMs, minMs = 400, maxMs = Math.max(baseMs * 4, 4000), canSchedule, onPoll }) {
    let timer = null;
    let idleCount = 0;

    const clear = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };

    const nextDelay = (overrideMs) => {
      if (overrideMs !== undefined) return Math.max(minMs, Number(overrideMs) || baseMs);
      const scale = Math.min(4, 1 + idleCount * 0.5);
      return Math.min(maxMs, Math.max(minMs, Math.round(baseMs * scale)));
    };

    const schedule = (overrideMs) => {
      clear();
      if (isHidden() || (canSchedule && !canSchedule())) return;
      timer = window.setTimeout(() => {
        timer = null;
        onPoll();
      }, nextDelay(overrideMs));
    };

    return {
      clear,
      schedule,
      isScheduled: () => timer !== null,
      noteActivity: () => { idleCount = 0; },
      noteIdle: () => { idleCount = Math.min(idleCount + 1, 6); },
      getIdleCount: () => idleCount,
    };
  }

  window.gutendocsAdmin = {
    isObj,
    isHidden,
    sel,
    disp,
    notify,
    removeNotice,
    normalizeRestRoute,
    fetchFsSeq,
    createPoller,
  };
})();
