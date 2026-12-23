/* global wp, gutendocsDocumentPanelState */
(function () {
  if (
    typeof wp === 'undefined' ||
    !wp.plugins ||
    !wp.components ||
    !wp.data ||
    !wp.element ||
    !wp.i18n ||
    typeof gutendocsDocumentPanelState === 'undefined'
  ) {
    return;
  }

  const PluginDocumentSettingPanel =
    (wp.editor && wp.editor.PluginDocumentSettingPanel) ||
    (wp.editPost && wp.editPost.PluginDocumentSettingPanel);

  if (!PluginDocumentSettingPanel || !wp.plugins.registerPlugin) {
    return;
  }

  const el = wp.element.createElement;
  const Fragment = wp.element.Fragment;
  const useEffect = wp.element.useEffect;
  const useState = wp.element.useState;
  const useSelect = wp.data.useSelect;
  const useDispatch = wp.data.useDispatch;
  const __ = wp.i18n.__;
  const TextControl = wp.components.TextControl;
  const TextareaControl = wp.components.TextareaControl;
  const SelectControl = wp.components.SelectControl;
  const Button = wp.components.Button;
  const BaseControl = wp.components.BaseControl;

  const GROUP_ORDER = [
    { id: 'seo', label: __('SEO', 'gutendocs') },
    { id: 'publishing', label: __('Publishing', 'gutendocs') },
    { id: 'redirects', label: __('Redirects', 'gutendocs') },
  ];

  const PROVENANCE_LABELS = {
    builtin: __('Built-in default', 'gutendocs'),
    defaults: __('Site defaults', 'gutendocs'),
    contentTypes: __('Content type default', 'gutendocs'),
    entry: __('Overridden', 'gutendocs'),
  };

  const SLUG_SEGMENT_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function hasOwn(obj, key) {
    return obj !== null && obj !== undefined && Object.prototype.hasOwnProperty.call(obj, key);
  }

  function cloneCleanObject(value) {
    if (Array.isArray(value)) {
      return value.slice();
    }
    if (!isPlainObject(value)) {
      return value;
    }
    const copy = {};
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      const v = value[k];
      if (v === undefined) {
        continue;
      }
      if (isPlainObject(v)) {
        const nested = cloneCleanObject(v);
        if (Object.keys(nested).length > 0) {
          copy[k] = nested;
        }
      } else {
        copy[k] = cloneCleanObject(v);
      }
    }
    return copy;
  }

  function getAtPath(obj, dotPath) {
    const parts = String(dotPath).split('.');
    let cursor = obj;
    for (let i = 0; i < parts.length; i += 1) {
      if (!isPlainObject(cursor) || !hasOwn(cursor, parts[i])) {
        return { found: false, value: undefined };
      }
      cursor = cursor[parts[i]];
    }
    return { found: true, value: cursor };
  }

  function setAtPath(obj, dotPath, value) {
    const next = cloneCleanObject(isPlainObject(obj) ? obj : {});
    const parts = String(dotPath).split('.');
    let cursor = next;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i];
      if (!isPlainObject(cursor[seg])) {
        cursor[seg] = {};
      }
      cursor = cursor[seg];
    }
    cursor[parts[parts.length - 1]] = Array.isArray(value) ? value.slice() : value;
    return cloneCleanObject(next);
  }

  function deleteAtPath(obj, dotPath) {
    const next = cloneCleanObject(isPlainObject(obj) ? obj : {});
    const parts = String(dotPath).split('.');
    const stack = [];
    let cursor = next;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i];
      if (!isPlainObject(cursor[seg])) {
        return next;
      }
      stack.push({ parent: cursor, key: seg });
      cursor = cursor[seg];
    }
    delete cursor[parts[parts.length - 1]];
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      const frame = stack[i];
      if (isPlainObject(frame.parent[frame.key]) && Object.keys(frame.parent[frame.key]).length === 0) {
        delete frame.parent[frame.key];
      }
    }
    return cloneCleanObject(next);
  }

  function validateAliasRouteClient(rawValue) {
    const value = String(rawValue || '').trim();
    if (!value) {
      return { valid: false, normalized: null, error: __('Enter a site-root path such as /old-path/.', 'gutendocs') };
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//')) {
      return { valid: false, normalized: null, error: __('Use a site-root path starting with /, not a full URL.', 'gutendocs') };
    }
    if (!value.startsWith('/')) {
      return { valid: false, normalized: null, error: __('Alias route must start with "/".', 'gutendocs') };
    }
    if (value.includes('?') || value.includes('#')) {
      return { valid: false, normalized: null, error: __('Remove query strings (?) and fragments (#).', 'gutendocs') };
    }
    if (value.includes('*')) {
      return { valid: false, normalized: null, error: __('Wildcards (*) are not supported in aliases.', 'gutendocs') };
    }
    if (value.includes('\\') || value.includes('//')) {
      return { valid: false, normalized: null, error: __('Remove backslashes and duplicate slashes.', 'gutendocs') };
    }
    if (value === '/') {
      return { valid: true, normalized: '/', error: null };
    }
    const stripped = value.replace(/^\/+|\/+$/g, '');
    if (!stripped) {
      return { valid: true, normalized: '/', error: null };
    }
    const segments = stripped.split('/');
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      if (seg === '.' || seg === '..') {
        return { valid: false, normalized: null, error: __('Dot segments (. or ..) are not allowed.', 'gutendocs') };
      }
      if (!SLUG_SEGMENT_RE.test(seg)) {
        return {
          valid: false,
          normalized: null,
          error: __('Use lowercase letters, digits, and interior hyphens in each segment.', 'gutendocs'),
        };
      }
    }
    return { valid: true, normalized: '/' + segments.join('/') + '/', error: null };
  }

  function FieldHeader(props) {
    const isOverridden = props.isOverridden;
    const provenance = props.provenance;
    const label = props.label;
    const onReset = props.onReset;

    const statusText = isOverridden
      ? __('Overridden', 'gutendocs')
      : provenance && provenance !== 'entry' && PROVENANCE_LABELS[provenance]
        ? PROVENANCE_LABELS[provenance]
        : __('Inherited', 'gutendocs');

    return el(
      'div',
      {
        style: {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          marginBottom: '4px',
        },
      },
      el(
        'span',
        {
          style: {
            fontSize: '11px',
            color: isOverridden ? '#1e1e1e' : '#50575e',
            fontWeight: isOverridden ? '600' : '400',
          },
        },
        statusText,
      ),
      isOverridden
        ? el(
            Button,
            {
              variant: 'link',
              onClick: onReset,
              'aria-label': __('Reset', 'gutendocs') + ' ' + label,
              style: {
                fontSize: '11px',
                height: 'auto',
                padding: 0,
              },
            },
            __('Reset', 'gutendocs'),
          )
        : null,
    );
  }

  function AliasListControl(props) {
    const field = props.field;
    const isOverridden = props.isOverridden;
    const value = Array.isArray(props.value) ? props.value : [];
    const onChange = props.onChange;
    const onReset = props.onReset;

    const serializedExternal = JSON.stringify(value);
    const [rows, setRows] = useState(value.slice());
    const [lastSynced, setLastSynced] = useState(serializedExternal);

    useEffect(
      function () {
        if (serializedExternal !== lastSynced) {
          setRows(value.slice());
          setLastSynced(serializedExternal);
        }
      },
      [serializedExternal, lastSynced],
    );

    function commitRows(nextRows) {
      setRows(nextRows);
      const nonEmpty = [];
      for (let i = 0; i < nextRows.length; i += 1) {
        const trimmed = String(nextRows[i] || '').trim();
        if (trimmed.length > 0) {
          nonEmpty.push(trimmed);
        }
      }
      if (nonEmpty.length === 0) {
        setLastSynced(JSON.stringify([]));
        onReset();
      } else {
        setLastSynced(JSON.stringify(nonEmpty));
        onChange(nonEmpty);
      }
    }

    const normalizedCounts = {};
    const validations = rows.map(function (row) {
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
        isOverridden: isOverridden,
        provenance: props.provenance,
        onReset: function () {
          setRows([]);
          setLastSynced(JSON.stringify([]));
          onReset();
        },
      }),
      el(
        BaseControl,
        {
          id: 'gutendocs-field-' + field.path.replace(/\./g, '-'),
          label: field.panel.label,
          help: __('Redirect old site-root paths (e.g. /guides/setup/) to this document.', 'gutendocs'),
        },
        el(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '6px' } },
          rows.map(function (row, idx) {
            const check = validations[idx];
            const isDuplicate =
              check.valid &&
              check.normalized &&
              normalizedCounts[check.normalized.toLowerCase()] > 1;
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
                    label: __('Alias route', 'gutendocs') + ' ' + String(idx + 1),
                    hideLabelFromVision: true,
                    value: row,
                    placeholder: '/old-path/',
                    __nextHasNoMarginBottom: true,
                    onChange: function (val) {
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
                    'aria-label': __('Remove alias', 'gutendocs') + ' ' + String(idx + 1),
                    onClick: function () {
                      const next = rows.filter(function (_, i) {
                        return i !== idx;
                      });
                      commitRows(next);
                    },
                  },
                  __('Remove', 'gutendocs'),
                ),
              ),
              errorMsg
                ? el(
                    'p',
                    {
                      role: 'alert',
                      style: {
                        margin: 0,
                        fontSize: '12px',
                        color: '#cc1818',
                      },
                    },
                    errorMsg,
                  )
                : null,
            );
          }),
          el(
            'div',
            null,
            el(
              Button,
              {
                variant: 'secondary',
                size: 'small',
                onClick: function () {
                  setRows(rows.concat(['']));
                },
              },
              __('Add alias', 'gutendocs'),
            ),
          ),
        ),
      ),
    );
  }

  function GutendocsDocumentPanel() {
    const [eventSnapshot, setEventSnapshot] = useState(null);

    useEffect(function () {
      function handleSnapshotUpdated(event) {
        if (event && event.detail && isPlainObject(event.detail)) {
          setEventSnapshot(event.detail);
        }
      }
      window.addEventListener('gutendocs:snapshot-updated', handleSnapshotUpdated);
      return function () {
        window.removeEventListener('gutendocs:snapshot-updated', handleSnapshotUpdated);
      };
    }, []);

    const editorData = useSelect(function (select) {
      const editor = select('core/editor');
      if (!editor) {
        return {
          currentPost: null,
          editedMeta: {},
          editedTitle: '',
        };
      }
      const currentPost = editor.getCurrentPost ? editor.getCurrentPost() : null;
      const rawMeta = editor.getEditedPostAttribute ? editor.getEditedPostAttribute('meta') : {};
      const editedTitle = editor.getEditedPostAttribute ? editor.getEditedPostAttribute('title') : '';
      return {
        currentPost: currentPost,
        editedMeta: isPlainObject(rawMeta) ? rawMeta : {},
        editedTitle: typeof editedTitle === 'string' ? editedTitle : '',
      };
    }, []);

    const dispatch = useDispatch('core/editor');
    const editPost = dispatch && dispatch.editPost ? dispatch.editPost : null;

    const liveGutendocs =
      editorData.currentPost && isPlainObject(editorData.currentPost.gutendocs)
        ? editorData.currentPost.gutendocs
        : null;

    const snapshot = {
      inherited:
        (eventSnapshot && isPlainObject(eventSnapshot.inherited) && eventSnapshot.inherited) ||
        (liveGutendocs && isPlainObject(liveGutendocs.inherited) && liveGutendocs.inherited) ||
        (isPlainObject(gutendocsDocumentPanelState.inherited) ? gutendocsDocumentPanelState.inherited : {}),
      effective:
        (eventSnapshot && isPlainObject(eventSnapshot.effective) && eventSnapshot.effective) ||
        (liveGutendocs && isPlainObject(liveGutendocs.effective) && liveGutendocs.effective) ||
        (isPlainObject(gutendocsDocumentPanelState.effective) ? gutendocsDocumentPanelState.effective : {}),
      provenance:
        (eventSnapshot && isPlainObject(eventSnapshot.provenance) && eventSnapshot.provenance) ||
        (liveGutendocs && isPlainObject(liveGutendocs.provenance) && liveGutendocs.provenance) ||
        (isPlainObject(gutendocsDocumentPanelState.provenance) ? gutendocsDocumentPanelState.provenance : {}),
      featuredImage:
        eventSnapshot && hasOwn(eventSnapshot, 'featuredImage')
          ? eventSnapshot.featuredImage
          : liveGutendocs && hasOwn(liveGutendocs, 'featuredImage')
            ? liveGutendocs.featuredImage
            : gutendocsDocumentPanelState.featuredImage || null,
    };

    const rawOverrides = editorData.editedMeta._gutendocs_overrides;
    const overrides = isPlainObject(rawOverrides)
      ? cloneCleanObject(rawOverrides)
      : isPlainObject(gutendocsDocumentPanelState.overrides) && rawOverrides === undefined
        ? cloneCleanObject(gutendocsDocumentPanelState.overrides)
        : {};

    function updateOverrides(nextOverrides) {
      if (!editPost) {
        return;
      }
      const nextMeta = Object.assign({}, editorData.editedMeta, {
        _gutendocs_overrides: cloneCleanObject(nextOverrides),
      });
      editPost({ meta: nextMeta });
    }

    const allFields = Array.isArray(gutendocsDocumentPanelState.metadataFields)
      ? gutendocsDocumentPanelState.metadataFields
      : [];
    const panelFields = allFields.filter(function (desc) {
      return (
        desc &&
        desc.binding &&
        desc.binding.kind === 'override' &&
        desc.panel &&
        typeof desc.panel.group === 'string' &&
        typeof desc.panel.control === 'string'
      );
    });

    function renderControl(field) {
      const overrideLookup = getAtPath(overrides, field.path);
      const inheritedLookup = getAtPath(snapshot.inherited, field.path);
      const isOverridden = overrideLookup.found;
      const provenance = snapshot.provenance[field.path] || 'builtin';
      const controlType = field.panel.control;

      function handleReset() {
        updateOverrides(deleteAtPath(overrides, field.path));
      }

      if (controlType === 'text') {
        let placeholder = inheritedLookup.found && typeof inheritedLookup.value === 'string'
          ? inheritedLookup.value
          : '';
        if (field.fallback === 'title' && (!placeholder || provenance === 'builtin')) {
          placeholder = editorData.editedTitle || placeholder;
        }
        return el(
          'div',
          { key: field.path, style: { marginBottom: '14px' } },
          el(FieldHeader, {
            label: field.panel.label,
            isOverridden: isOverridden,
            provenance: provenance,
            onReset: handleReset,
          }),
          el(TextControl, {
            label: field.panel.label,
            value: isOverridden ? String(overrideLookup.value) : '',
            placeholder: placeholder,
            __nextHasNoMarginBottom: true,
            onChange: function (val) {
              if (String(val).trim() === '') {
                handleReset();
              } else {
                updateOverrides(setAtPath(overrides, field.path, val));
              }
            },
          }),
        );
      }

      if (controlType === 'textarea') {
        const placeholder =
          inheritedLookup.found && typeof inheritedLookup.value === 'string'
            ? inheritedLookup.value
            : '';
        return el(
          'div',
          { key: field.path, style: { marginBottom: '14px' } },
          el(FieldHeader, {
            label: field.panel.label,
            isOverridden: isOverridden,
            provenance: provenance,
            onReset: handleReset,
          }),
          el(TextareaControl, {
            label: field.panel.label,
            value: isOverridden ? String(overrideLookup.value) : '',
            placeholder: placeholder,
            rows: 3,
            __nextHasNoMarginBottom: true,
            onChange: function (val) {
              if (String(val).trim() === '') {
                handleReset();
              } else {
                updateOverrides(setAtPath(overrides, field.path, val));
              }
            },
          }),
        );
      }

      if (controlType === 'tristate') {
        const inheritedBool = Boolean(inheritedLookup.value);
        const currentValue = !isOverridden
          ? 'inherit'
          : overrideLookup.value === true
            ? 'true'
            : 'false';
        const inheritLabel = inheritedBool
          ? __('Inherit (currently On)', 'gutendocs')
          : __('Inherit (currently Off)', 'gutendocs');

        return el(
          'div',
          { key: field.path, style: { marginBottom: '14px' } },
          el(FieldHeader, {
            label: field.panel.label,
            isOverridden: isOverridden,
            provenance: provenance,
            onReset: handleReset,
          }),
          el(SelectControl, {
            label: field.panel.label,
            value: currentValue,
            __nextHasNoMarginBottom: true,
            options: [
              { label: inheritLabel, value: 'inherit' },
              { label: __('On', 'gutendocs'), value: 'true' },
              { label: __('Off', 'gutendocs'), value: 'false' },
            ],
            onChange: function (val) {
              if (val === 'inherit') {
                handleReset();
              } else {
                updateOverrides(setAtPath(overrides, field.path, val === 'true'));
              }
            },
          }),
        );
      }

      if (controlType === 'image') {
        const inheritedImg =
          inheritedLookup.found && typeof inheritedLookup.value === 'string'
            ? inheritedLookup.value
            : '';
        const placeholder = inheritedImg || snapshot.featuredImage || './assets/social.jpg';
        const helpText = inheritedImg
          ? __('Entry-relative local image path. Inherited default: ', 'gutendocs') + inheritedImg
          : __('Entry-relative local image path. Leave empty to use Featured Image or site defaults.', 'gutendocs');

        return el(
          'div',
          { key: field.path, style: { marginBottom: '14px' } },
          el(FieldHeader, {
            label: field.panel.label,
            isOverridden: isOverridden,
            provenance: provenance,
            onReset: handleReset,
          }),
          el(TextControl, {
            label: field.panel.label,
            value: isOverridden ? String(overrideLookup.value) : '',
            placeholder: placeholder,
            help: helpText,
            __nextHasNoMarginBottom: true,
            onChange: function (val) {
              if (String(val).trim() === '') {
                handleReset();
              } else {
                updateOverrides(setAtPath(overrides, field.path, val));
              }
            },
          }),
        );
      }

      if (controlType === 'route-list') {
        return el(AliasListControl, {
          key: field.path,
          field: field,
          isOverridden: isOverridden,
          provenance: provenance,
          value: isOverridden && Array.isArray(overrideLookup.value) ? overrideLookup.value : [],
          onChange: function (nextList) {
            updateOverrides(setAtPath(overrides, field.path, nextList));
          },
          onReset: handleReset,
        });
      }

      return null;
    }

    const groupsToRender = GROUP_ORDER.map(function (group) {
      const fields = panelFields.filter(function (f) {
        return f.panel.group === group.id;
      });
      return { group: group, fields: fields };
    }).filter(function (entry) {
      return entry.fields.length > 0;
    });

    return el(
      PluginDocumentSettingPanel,
      {
        name: 'gutendocs-document-settings',
        title: __('Gutendocs', 'gutendocs'),
        className: 'gutendocs-document-panel',
      },
      groupsToRender.map(function (entry, groupIdx) {
        return el(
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
            el(
              'h3',
              {
                style: {
                  fontSize: '12px',
                  fontWeight: '600',
                  margin: '0 0 10px 0',
                  color: '#1e1e1e',
                },
              },
              entry.group.label,
            ),
            entry.fields.map(renderControl),
          ),
        );
      }),
    );
  }

  wp.plugins.registerPlugin('gutendocs-document-panel', {
    render: GutendocsDocumentPanel,
  });
})();
