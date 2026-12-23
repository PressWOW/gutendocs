(() => {
  const storageKey = 'gutendocs:tabs:v1';
  const groups = [];

  function preferences() {
    try {
      const saved = JSON.parse(window.localStorage.getItem(storageKey));
      if (Array.isArray(saved)) return saved.filter((item) => item?.key || item?.label);
    } catch {
      // Storage may be blocked or contain stale data.
    }
    return [];
  }

  function identity(tab) {
    return { key: tab.getAttribute('data-gd-tab-key'), label: tab.getAttribute('data-gd-tab-label') };
  }

  function activate(group, index) {
    group.tabs.forEach((tab, i) => {
      tab.setAttribute('aria-selected', String(i === index));
      tab.setAttribute('tabindex', i === index ? '0' : '-1');
      group.panels[i].hidden = i !== index;
    });
  }

  function restore(group, choices) {
    for (const { key, label } of choices) {
      let index = key ? group.tabs.findIndex((tab) => identity(tab).key === key) : -1;
      if (index < 0 && key)
        index = group.tabs.findIndex((tab) => !identity(tab).key && identity(tab).label === key);
      if (index < 0 && label) index = group.tabs.findIndex((tab) => identity(tab).label === label);
      if (index < 0 && label) index = group.tabs.findIndex((tab) => identity(tab).key === label);
      if (index >= 0) {
        activate(group, index);
        return;
      }
    }
  }

  function select(group, index) {
    activate(group, index);
    const choice = identity(group.tabs[index]);
    for (const other of groups) if (other !== group) restore(other, [choice]);
    const saved = preferences().filter((item) => (item.key || item.label) !== (choice.key || choice.label));
    try {
      window.localStorage.setItem(storageKey, JSON.stringify([choice, ...saved.slice(0, 31)]));
    } catch {
      // Same-page synchronization works without persistent storage.
    }
  }

  function init() {
    const saved = preferences();
    for (const root of document.querySelectorAll('[data-gd-tabs]')) {
      // Exclude descendant tab groups from both focus and selection.
      const own = (role) =>
        [...root.querySelectorAll('[role="' + role + '"]')].filter(
          (el) => el.closest('[data-gd-tabs]') === root,
        );
      const [list] = own('tablist');
      const tabs = own('tab');
      const panels = own('tabpanel');
      if (!list || !tabs.length || panels.length !== tabs.length) continue;
      const group = { tabs, panels };
      groups.push(group);
      restore(group, saved);
      list.addEventListener('click', (event) => {
        const i = tabs.indexOf(event.target.closest('[role="tab"]'));
        if (i >= 0) select(group, i);
      });
      list.addEventListener('keydown', (event) => {
        const i = tabs.indexOf(event.target.closest?.('[role="tab"]') ?? event.target);
        if (i < 0) return;
        const step = window.getComputedStyle?.(list)?.direction === 'rtl' ? -1 : 1;
        const moves = { ArrowRight: i + step, ArrowLeft: i - step, Home: 0, End: tabs.length - 1 };
        if (!Object.hasOwn(moves, event.key)) return;
        event.preventDefault();
        const index = (moves[event.key] + tabs.length) % tabs.length;
        select(group, index);
        tabs[index].focus();
      });
    }
    window.addEventListener('storage', (event) => {
      if (event.key !== storageKey) return;
      const saved = preferences();
      for (const group of groups) restore(group, saved);
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
