/**
 * Gutendocs Bridge - Shared Admin Script Helpers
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

  const entityHashes = new Map();
  let mutationQueue = Promise.resolve();
  const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

  const enqueueMutation = (fn) => {
    const next = mutationQueue.then(fn, fn);
    mutationQueue = next.then(() => undefined, () => undefined);
    return next;
  };

  const entityKey = (postType, id) => (postType && Number(id) > 0 ? `${postType}:${Number(id)}` : '');

  function setEntityBaseHash(postType, id, hash) {
    const key = entityKey(postType, id);
    if (key && typeof hash === 'string' && hash) entityHashes.set(key, hash);
  }

  function getEntityBaseHash(postType, id) {
    const key = entityKey(postType, id);
    if (!key) return '';
    const cached = entityHashes.get(key);
    if (cached) return cached;
    const hash = sel('core')?.getEntityRecord?.('postType', postType, Number(id))?.gutendocs?.baseHash;
    if (typeof hash === 'string' && hash) {
      entityHashes.set(key, hash);
      return hash;
    }
    return '';
  }

  function matchRestBase(route, base) {
    if (route === base) return 0;
    if (route.startsWith(`${base}/`)) {
      const rest = route.slice(base.length + 1);
      if (/^\d+$/.test(rest)) return Number(rest);
    }
    return -1;
  }

  function installEntitySyncMiddleware(config) {
    if (!isObj(config) || typeof wp === 'undefined' || !wp.apiFetch?.use || window.__gutendocsEntitySyncInstalled) {
      return;
    }
    window.__gutendocsEntitySyncInstalled = true;
    const managedEntries = Object.entries(isObj(config.managedRestBases) ? config.managedRestBases : {})
      .filter(([, base]) => typeof base === 'string' && base)
      .map(([postType, base]) => [postType, base.replace(/\/+$/, '')]);
    const navBase = (typeof config.navigationBase === 'string' && config.navigationBase ? config.navigationBase : '/wp/v2/navigation').replace(/\/+$/, '');

    const recordResponse = (match, result) => {
      for (const item of Array.isArray(result) ? result : isObj(result) ? [result] : []) {
        if (!isObj(item)) continue;
        if (match) setEntityBaseHash(match.postType, item.id, item.gutendocs?.baseHash);
        for (const host of Array.isArray(item.gutendocs?.updatedHosts) ? item.gutendocs.updatedHosts : []) {
          if (!isObj(host) || !(host.id > 0) || !host.postType || typeof host.baseHash !== 'string') continue;
          setEntityBaseHash(host.postType, host.id, host.baseHash);
          try { window.dispatchEvent(new CustomEvent('gutendocs:host-hash-updated', { detail: host })); } catch {}
        }
      }
    };

    wp.apiFetch.use(async (options, next) => {
      const method = (options?.method || 'GET').toUpperCase();
      const route = normalizeRestRoute(typeof options?.path === 'string' ? options.path : typeof options?.url === 'string' ? options.url : '');
      if (!route || route.startsWith('/gutendocs/v1/') || route.includes('/autosaves') || route.includes('/revisions')) {
        return next(options);
      }
      let match = null;
      for (const [postType, base] of managedEntries) {
        const id = matchRestBase(route, base);
        if (id >= 0) {
          match = { postType, id };
          break;
        }
      }
      if (!match && matchRestBase(route, navBase) < 0) return next(options);

      if (!MUTATION_METHODS.has(method)) {
        const res = await next(options);
        recordResponse(match, res);
        return res;
      }

      const run = async () => {
        const headers = options?.headers;
        const hasHash = isObj(headers) && Object.keys(headers).some((k) => k.toLowerCase() === 'x-gutendocs-base-hash' && Boolean(headers[k]));
        const hash = match && match.id > 0 && !hasHash ? getEntityBaseHash(match.postType, match.id) : '';
        const res = await next(hash ? { ...options, headers: { ...(headers || {}), 'X-Gutendocs-Base-Hash': hash } } : options);
        recordResponse(match, res);
        return res;
      };
      return options?.__gutendocsQueued ? run() : enqueueMutation(run);
    });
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
    enqueueMutation,
    setEntityBaseHash,
    getEntityBaseHash,
    installEntitySyncMiddleware,
  };

  if (typeof window !== 'undefined' && isObj(window.gutendocsEntitySyncConfig)) {
    installEntitySyncMiddleware(window.gutendocsEntitySyncConfig);
  }
})();
