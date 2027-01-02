/* global wp, gutendocsDocumentPanelState */
(() => {
  'use strict';

  if (
    typeof wp === 'undefined' ||
    !wp.plugins ||
    !wp.components ||
    !wp.data ||
    !wp.element ||
    !wp.i18n ||
    typeof gutendocsDocumentPanelState === 'undefined' ||
    !window.gutendocsAdmin
  ) {
    return;
  }

  const PluginDocumentSettingPanel =
    wp.editor?.PluginDocumentSettingPanel || wp.editPost?.PluginDocumentSettingPanel;
  if (!PluginDocumentSettingPanel || !wp.plugins.registerPlugin) return;

  const { isObj } = window.gutendocsAdmin;
  const { createElement: el, Fragment, useEffect, useState } = wp.element;
  const { useSelect, useDispatch } = wp.data;
  const { __ } = wp.i18n;
  const { TextControl, TextareaControl, SelectControl, Button, BaseControl } = wp.components;

  const GROUP_ORDER = [
    { id: 'navigation', label: __('Navigation', 'gutendocs') },
    { id: 'seo', label: __('SEO', 'gutendocs') },
    { id: 'publishing', label: __('Publishing', 'gutendocs') },
    { id: 'redirects', label: __('Redirects', 'gutendocs') },
  ];

  const PROVENANCE_LABELS = {
    builtin: __('Built-in default', 'gutendocs'),
    defaults: __('Site defaults', 'gutendocs'),
    postType: __('Post type pattern', 'gutendocs'),
    entry: __('Overridden', 'gutendocs'),
  };

  const SLUG_SEGMENT_RE = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/;
  const hasOwn = (obj, key) => obj != null && Object.prototype.hasOwnProperty.call(obj, key);

  function cloneCleanObject(value) {
    if (Array.isArray(value)) return value.slice();
    if (!isObj(value)) return value;
    const copy = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (isObj(v)) {
        const nested = cloneCleanObject(v);
        if (Object.keys(nested).length > 0) copy[k] = nested;
      } else {
        copy[k] = cloneCleanObject(v);
      }
    }
    return copy;
  }

  function getAtPath(obj, dotPath) {
    let cursor = obj;
    for (const seg of String(dotPath).split('.')) {
      if (!isObj(cursor) || !hasOwn(cursor, seg)) return { found: false, value: undefined };
      cursor = cursor[seg];
    }
    return { found: true, value: cursor };
  }

  function setAtPath(obj, dotPath, value) {
    const next = cloneCleanObject(isObj(obj) ? obj : {});
    const parts = String(dotPath).split('.');
    let cursor = next;
    for (let i = 0; i < parts.length - 1; i += 1) {
      if (!isObj(cursor[parts[i]])) cursor[parts[i]] = {};
      cursor = cursor[parts[i]];
    }
    cursor[parts[parts.length - 1]] = Array.isArray(value) ? value.slice() : value;
    return cloneCleanObject(next);
  }

  function deleteAtPath(obj, dotPath) {
    const next = cloneCleanObject(isObj(obj) ? obj : {});
    const parts = String(dotPath).split('.');
    const stack = [];
    let cursor = next;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i];
      if (!isObj(cursor[seg])) return next;
      stack.push({ parent: cursor, key: seg });
      cursor = cursor[seg];
    }
    delete cursor[parts[parts.length - 1]];
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      const { parent, key } = stack[i];
      if (isObj(parent[key]) && Object.keys(parent[key]).length === 0) delete parent[key];
    }
    return cloneCleanObject(next);
  }

  function validateAliasRouteClient(rawValue) {
    const fail = (msg) => ({ valid: false, normalized: null, error: __(msg, 'gutendocs') });
    const value = String(rawValue || '').trim();
    if (!value) return fail('Enter a site-root path such as /old-path/.');
    if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//')) {
      return fail('Use a site-root path starting with /, not a full URL.');
    }
    if (!value.startsWith('/')) return fail('Alias route must start with "/".');
    if (value.includes('?') || value.includes('#')) return fail('Remove query strings (?) and fragments (#).');
    if (value.includes('*')) return fail('Wildcards (*) are not supported in aliases.');
    if (value.includes('\\') || value.includes('//')) return fail('Remove backslashes and duplicate slashes.');
    const stripped = value.replace(/^\/+|\/+$/g, '');
    if (!stripped) return { valid: true, normalized: '/', error: null };
    const segments = stripped.split('/');
    for (const seg of segments) {
      if (seg === '.' || seg === '..') return fail('Dot segments (. or ..) are not allowed.');
      if (!SLUG_SEGMENT_RE.test(seg)) {
        return fail('Use ASCII letters, digits, and interior hyphens in each segment.');
      }
    }
    return { valid: true, normalized: `/${segments.map((seg) => seg.toLowerCase()).join('/')}/`, error: null };
  }

  function FieldHeader({ isOverridden, provenance, label, onReset }) {
    const statusText = isOverridden
      ? __('Overridden', 'gutendocs')
      : provenance && provenance !== 'entry' && PROVENANCE_LABELS[provenance]
        ? PROVENANCE_LABELS[provenance]
        : __('Inherited', 'gutendocs');

    return el(
      'div',
      { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginBottom: '4px' } },
      el('span', { style: { fontSize: '11px', color: isOverridden ? '#1e1e1e' : '#50575e', fontWeight: isOverridden ? '600' : '400' } }, statusText),
      isOverridden
        ? el(
            Button,
            {
              variant: 'link',
              onClick: onReset,
              'aria-label': `${__('Reset', 'gutendocs')} ${label}`,
              style: { fontSize: '11px', height: 'auto', padding: 0 },
            },
            __('Reset', 'gutendocs'),
          )
        : null,
    );
  }

  function AliasListControl({ field, isOverridden, provenance, value: rawValue, onChange, onReset }) {
    const value = Array.isArray(rawValue) ? rawValue : [];
    const serializedExternal = JSON.stringify(value);
    const [rows, setRows] = useState(value.slice());
    const [lastSynced, setLastSynced] = useState(serializedExternal);

    useEffect(() => {
      if (serializedExternal !== lastSynced) {
        setRows(value.slice());
        setLastSynced(serializedExternal);
      }
    }, [serializedExternal, lastSynced]);

    function commitRows(nextRows) {
      setRows(nextRows);
      const nonEmpty = nextRows.map((r) => String(r || '').trim()).filter(Boolean);
      setLastSynced(JSON.stringify(nonEmpty));
      if (nonEmpty.length === 0) onReset();
      else onChange(nonEmpty);
    }

    const normalizedCounts = {};
    const validations = rows.map((row) => {
      const check = validateAliasRouteClient(row);
      if (check.valid && check.normalized) {
        const key = check.normalized.toLowerCase();
        normalizedCounts[key] = (normalizedCounts[key] || 0) + 1;
      }
      return check;
    });

    return el(
      'div',
      { style: { marginBottom: '16px' } },
      el(FieldHeader, {
        label: field.panel.label,
        isOverridden,
        provenance,
        onReset: () => {
          setRows([]);
          setLastSynced(JSON.stringify([]));
          onReset();
        },
      }),
      el(
        BaseControl,
        {
          id: `gutendocs-field-${field.path.replace(/\./g, '-')}`,
          label: field.panel.label,
          help: __('Redirect old site-root paths (e.g. /guides/setup/) to this document.', 'gutendocs'),
        },
        el(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '6px' } },
          rows.map((row, idx) => {
            const check = validations[idx];
            const isDuplicate = check.valid && check.normalized && normalizedCounts[check.normalized.toLowerCase()] > 1;
            const errorMsg =
              row.trim() === ''
                ? null
                : !check.valid
                  ? check.error
                  : isDuplicate
                    ? __('Duplicate alias route.', 'gutendocs')
                    : null;

            return el(
              'div',
              { key: String(idx), style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
              el(
                'div',
                { style: { display: 'flex', alignItems: 'flex-start', gap: '6px' } },
                el(
                  'div',
                  { style: { flex: '1 1 auto' } },
                  el(TextControl, {
                    label: `${__('Alias route', 'gutendocs')} ${idx + 1}`,
                    hideLabelFromVision: true,
                    value: row,
                    placeholder: '/old-path/',
                    __nextHasNoMarginBottom: true,
                    onChange: (val) => {
                      const next = rows.slice();
                      next[idx] = val;
                      commitRows(next);
                    },
                  }),
                ),
                el(
                  Button,
                  {
                    variant: 'tertiary',
                    isDestructive: true,
                    size: 'small',
                    'aria-label': `${__('Remove alias', 'gutendocs')} ${idx + 1}`,
                    onClick: () => commitRows(rows.filter((_, i) => i !== idx)),
                  },
                  __('Remove', 'gutendocs'),
                ),
              ),
              errorMsg
                ? el('p', { role: 'alert', style: { margin: 0, fontSize: '12px', color: '#cc1818' } }, errorMsg)
                : null,
            );
          }),
          el(
            'div',
            null,
            el(Button, { variant: 'secondary', size: 'small', onClick: () => setRows(rows.concat([''])) }, __('Add alias', 'gutendocs')),
          ),
        ),
      ),
    );
  }

  function GutendocsDocumentPanel() {
    const [eventSnapshot, setEventSnapshot] = useState(null);

    useEffect(() => {
      const handleSnapshotUpdated = (event) => {
        if (isObj(event?.detail)) setEventSnapshot(event.detail);
      };
      window.addEventListener('gutendocs:snapshot-updated', handleSnapshotUpdated);
      return () => window.removeEventListener('gutendocs:snapshot-updated', handleSnapshotUpdated);
    }, []);

    const editorData = useSelect((select) => {
      const editor = select('core/editor');
      if (!editor) return { currentPost: null, editedMeta: {}, editedTitle: '' };
      const rawMeta = editor.getEditedPostAttribute?.('meta') ?? {};
      const rawTitle = editor.getEditedPostAttribute?.('title');
      return {
        currentPost: editor.getCurrentPost?.() ?? null,
        editedMeta: isObj(rawMeta) ? rawMeta : {},
        editedTitle: typeof rawTitle === 'string' ? rawTitle : '',
      };
    }, []);

    const editPost = useDispatch('core/editor')?.editPost || null;
    const liveGutendocs = isObj(editorData.currentPost?.gutendocs) ? editorData.currentPost.gutendocs : null;

    const pickObj = (key) =>
      (isObj(eventSnapshot?.[key]) && eventSnapshot[key]) ||
      (isObj(liveGutendocs?.[key]) && liveGutendocs[key]) ||
      (isObj(gutendocsDocumentPanelState[key]) ? gutendocsDocumentPanelState[key] : {});

    const snapshot = {
      inherited: pickObj('inherited'),
      effective: pickObj('effective'),
      provenance: pickObj('provenance'),
      featuredImage: hasOwn(eventSnapshot, 'featuredImage')
        ? eventSnapshot.featuredImage
        : hasOwn(liveGutendocs, 'featuredImage')
          ? liveGutendocs.featuredImage
          : gutendocsDocumentPanelState.featuredImage || null,
    };

    const rawOverrides = editorData.editedMeta._gutendocs_overrides;
    const overrides = isObj(rawOverrides)
      ? cloneCleanObject(rawOverrides)
      : rawOverrides === undefined && isObj(gutendocsDocumentPanelState.overrides)
        ? cloneCleanObject(gutendocsDocumentPanelState.overrides)
        : {};

    const updateOverrides = (nextOverrides) => {
      if (!editPost) return;
      editPost({ meta: { ...editorData.editedMeta, _gutendocs_overrides: cloneCleanObject(nextOverrides) } });
    };

    const allFields = Array.isArray(gutendocsDocumentPanelState.metadataFields)
      ? gutendocsDocumentPanelState.metadataFields
      : [];
    const panelFields = allFields.filter(
      (desc) =>
        desc?.binding?.kind === 'override' &&
        typeof desc?.panel?.group === 'string' &&
        typeof desc?.panel?.control === 'string',
    );

    function renderControl(field) {
      const overrideLookup = getAtPath(overrides, field.path);
      const inheritedLookup = getAtPath(snapshot.inherited, field.path);
      const isOverridden = overrideLookup.found;
      const provenance = snapshot.provenance[field.path] || 'builtin';
      const { control: controlType, label } = field.panel;
      const handleReset = () => updateOverrides(deleteAtPath(overrides, field.path));

      if (controlType === 'route-list') {
        return el(AliasListControl, {
          key: field.path,
          field,
          isOverridden,
          provenance,
          value: isOverridden && Array.isArray(overrideLookup.value) ? overrideLookup.value : [],
          onChange: (nextList) => updateOverrides(setAtPath(overrides, field.path, nextList)),
          onReset: handleReset,
        });
      }

      const inheritedStr = inheritedLookup.found && typeof inheritedLookup.value === 'string' ? inheritedLookup.value : '';
      const placeholderStr = field.path === 'navTitle' && editorData.editedTitle !== '' ? editorData.editedTitle : inheritedStr;
      const onStringChange = (val) =>
        String(val).trim() === '' ? handleReset() : updateOverrides(setAtPath(overrides, field.path, val));

      let inputEl = null;
      if (controlType === 'text') {
        inputEl = el(TextControl, {
          label,
          value: isOverridden ? String(overrideLookup.value) : '',
          placeholder: placeholderStr,
          __nextHasNoMarginBottom: true,
          onChange: onStringChange,
        });
      } else if (controlType === 'textarea') {
        inputEl = el(TextareaControl, {
          label,
          value: isOverridden ? String(overrideLookup.value) : '',
          placeholder: inheritedStr,
          rows: 3,
          __nextHasNoMarginBottom: true,
          onChange: onStringChange,
        });
      } else if (controlType === 'tristate') {
        const currentValue = !isOverridden ? 'inherit' : overrideLookup.value === true ? 'true' : 'false';
        const inheritLabel = inheritedLookup.value
          ? __('Inherit (currently On)', 'gutendocs')
          : __('Inherit (currently Off)', 'gutendocs');
        inputEl = el(SelectControl, {
          label,
          value: currentValue,
          __nextHasNoMarginBottom: true,
          options: [
            { label: inheritLabel, value: 'inherit' },
            { label: __('On', 'gutendocs'), value: 'true' },
            { label: __('Off', 'gutendocs'), value: 'false' },
          ],
          onChange: (val) => (val === 'inherit' ? handleReset() : updateOverrides(setAtPath(overrides, field.path, val === 'true'))),
        });
      } else if (controlType === 'image') {
        inputEl = el(TextControl, {
          label,
          value: isOverridden ? String(overrideLookup.value) : '',
          placeholder: inheritedStr || snapshot.featuredImage || './assets/social.jpg',
          help: inheritedStr
            ? __('Entry-relative local image path. Inherited default: ', 'gutendocs') + inheritedStr
            : __('Entry-relative local image path. Leave empty to use Featured Image or site defaults.', 'gutendocs'),
          __nextHasNoMarginBottom: true,
          onChange: onStringChange,
        });
      }

      if (!inputEl) return null;
      return el(
        'div',
        { key: field.path, style: { marginBottom: '14px' } },
        el(FieldHeader, { label, isOverridden, provenance, onReset: handleReset }),
        inputEl,
      );
    }

    const groupsToRender = GROUP_ORDER
      .map((group) => ({ group, fields: panelFields.filter((f) => f.panel.group === group.id) }))
      .filter((entry) => entry.fields.length > 0);

    return el(
      PluginDocumentSettingPanel,
      { name: 'gutendocs-document-settings', title: __('Gutendocs', 'gutendocs'), className: 'gutendocs-document-panel' },
      groupsToRender.map((entry, groupIdx) =>
        el(
          Fragment,
          { key: entry.group.id },
          el(
            'div',
            {
              style: {
                paddingTop: groupIdx === 0 ? '0' : '12px',
                marginTop: groupIdx === 0 ? '0' : '12px',
                borderTop: groupIdx === 0 ? 'none' : '1px solid #e0e0e0',
              },
            },
            el('h3', { style: { fontSize: '12px', fontWeight: '600', margin: '0 0 10px 0', color: '#1e1e1e' } }, entry.group.label),
            entry.fields.map(renderControl),
          ),
        ),
      ),
    );
  }

  wp.plugins.registerPlugin('gutendocs-document-panel', { render: GutendocsDocumentPanel });
})();
