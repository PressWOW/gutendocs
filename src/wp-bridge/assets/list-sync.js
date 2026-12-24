/* global wp, gutendocsListSyncState */
(function () {
  'use strict';

  if (typeof wp === 'undefined' || !wp.apiFetch || typeof gutendocsListSyncState === 'undefined') {
    return;
  }

  var postType = String(gutendocsListSyncState.postType || 'post');
  var typeLabel = String(gutendocsListSyncState.typeLabel || postType);
  var initialDigest = String(gutendocsListSyncState.initialDigest || '');
  var baseIntervalMs = Math.max(1500, Number(gutendocsListSyncState.pollInterval) || 3000);
  var backoffMs = baseIntervalMs;
  var pollTimer = null;
  var inFlight = false;
  var unloading = false;

  function findNoticeAnchor() {
    var wrap = document.querySelector('.wrap');
    if (!wrap) return null;
    var headerEnd = wrap.querySelector('.wp-header-end');
    if (headerEnd) return { parent: headerEnd.parentNode, after: headerEnd };
    var heading = wrap.querySelector('h1');
    if (heading) return { parent: heading.parentNode, after: heading };
    return { parent: wrap, after: null };
  }

  function insertNoticeElement(el) {
    var anchor = findNoticeAnchor();
    if (!anchor || !anchor.parent) return;
    if (anchor.after && anchor.after.nextSibling) {
      anchor.parent.insertBefore(el, anchor.after.nextSibling);
    } else {
      anchor.parent.appendChild(el);
    }
  }

  function renderUpdateNotice(imported) {
    var existing = document.getElementById('gutendocs-list-updates-notice');
    if (!existing) {
      existing = document.createElement('div');
      existing.id = 'gutendocs-list-updates-notice';
      existing.className = 'notice notice-info gutendocs-list-updates-notice';
      existing.setAttribute('role', 'status');
      insertNoticeElement(existing);
    }

    var p = document.createElement('p');
    var labelLower = typeLabel.toLowerCase();
    var textPrefix;
    if (Array.isArray(imported) && imported.length > 0) {
      textPrefix =
        postType === 'page'
          ? 'New pages available on disk. '
          : postType === 'post'
          ? 'New posts available on disk. '
          : 'New ' + labelLower + ' available on disk. ';
    } else {
      textPrefix = 'Changes to ' + labelLower + ' on disk are available. ';
    }
    p.appendChild(document.createTextNode(textPrefix));

    var link = document.createElement('a');
    link.href = window.location.href;
    link.textContent = 'Refresh list';
    link.addEventListener('click', function (ev) {
      ev.preventDefault();
      window.location.reload();
    });
    p.appendChild(link);

    while (existing.firstChild) {
      existing.removeChild(existing.firstChild);
    }
    existing.appendChild(p);
  }

  function clearUpdateNotice() {
    var existing = document.getElementById('gutendocs-list-updates-notice');
    if (existing && existing.parentNode) {
      existing.parentNode.removeChild(existing);
    }
  }

  function renderDiagnosticsNotice(diagnostics) {
    var list = Array.isArray(diagnostics) ? diagnostics : [];
    var existing = document.querySelector('.gutendocs-list-diagnostics-notice');

    if (list.length === 0) {
      if (existing && existing.parentNode) {
        existing.parentNode.removeChild(existing);
      }
      return;
    }

    if (!existing) {
      existing = document.createElement('div');
      existing.className = 'notice notice-error gutendocs-list-diagnostics-notice';
      existing.setAttribute('data-gutendocs-diagnostics', '1');
      insertNoticeElement(existing);
    }

    while (existing.firstChild) {
      existing.removeChild(existing.firstChild);
    }

    var p = document.createElement('p');
    var strong = document.createElement('strong');
    strong.textContent = 'Markdown validation errors on disk (fix these files to publish or edit updates):';
    p.appendChild(strong);
    existing.appendChild(p);

    var ul = document.createElement('ul');
    ul.style.listStyle = 'disc';
    ul.style.marginLeft = '1.5em';
    for (var i = 0; i < list.length; i += 1) {
      var diag = list[i];
      if (!diag || typeof diag !== 'object') continue;
      var li = document.createElement('li');
      var code = document.createElement('code');
      var file = String(diag.relativeFile || diag.file || '');
      var line = Number(diag.line) || 1;
      var col = Number(diag.column) || 1;
      code.textContent = file + ':' + String(line) + ':' + String(col);
      li.appendChild(code);
      li.appendChild(document.createTextNode(' - ' + String(diag.message || 'Validation error.')));
      ul.appendChild(li);
    }
    existing.appendChild(ul);
  }

  function scheduleNext(ms) {
    if (pollTimer !== null) {
      window.clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (unloading) return;
    pollTimer = window.setTimeout(function () {
      pollTimer = null;
      pollList();
    }, Math.max(1000, ms));
  }

  async function pollList() {
    if (unloading || inFlight) {
      return;
    }
    inFlight = true;
    try {
      var res = await wp.apiFetch({
        path: '/gutendocs/v1/list/' + encodeURIComponent(postType),
        method: 'GET',
      });
      backoffMs = baseIntervalMs;
      if (res && typeof res === 'object') {
        if (Array.isArray(res.diagnostics)) {
          renderDiagnosticsNotice(res.diagnostics);
        }
        if (res.status === 'ok' && typeof res.digest === 'string' && res.digest) {
          if (initialDigest && res.digest !== initialDigest) {
            renderUpdateNotice(res.imported);
          } else {
            clearUpdateNotice();
          }
        }
      }
    } catch (_) {
      backoffMs = Math.min(15000, backoffMs * 2);
    } finally {
      inFlight = false;
      if (!unloading) {
        scheduleNext(backoffMs);
      }
    }
  }

  function onResume() {
    if (unloading) return;
    if (typeof document.visibilityState === 'string' && document.visibilityState === 'hidden') {
      return;
    }
    backoffMs = baseIntervalMs;
    scheduleNext(250);
  }

  window.addEventListener('online', onResume);
  window.addEventListener('focus', onResume);
  document.addEventListener('visibilitychange', onResume);
  window.addEventListener('beforeunload', function () {
    unloading = true;
    window.removeEventListener('online', onResume);
    window.removeEventListener('focus', onResume);
    document.removeEventListener('visibilitychange', onResume);
    if (pollTimer !== null) {
      window.clearTimeout(pollTimer);
      pollTimer = null;
    }
  });

  scheduleNext(baseIntervalMs);
})();
