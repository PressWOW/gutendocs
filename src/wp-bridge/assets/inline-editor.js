/**
 * Gutendocs Inline Tooltips - Gutenberg RichText Format & Popover (CC0-1.0)
 */
/* global wp */
(() => {
  'use strict';

  const { registerFormatType, insertObject, remove, getActiveFormat, useAnchor } = wp.richText;
  const { RichTextToolbarButton } = wp.blockEditor;
  const { Popover, TextControl, SelectControl, Button } = wp.components;
  const { createElement: el, Fragment, useEffect, useRef, useState } = wp.element;
  const { __ } = wp.i18n;

  const FORMAT = 'gutendocs/tooltip';
  const ICONS = ['info', 'help', 'warning', 'tip'];
  const ICON_OPTIONS = ICONS.map((value) => ({ value, label: __(value[0].toUpperCase() + value.slice(1), 'gutendocs') }));

  const singleLine = (raw) => String(raw ?? '').replace(/\r?\n/g, ' ');
  const safeIcon = (raw) => (ICONS.includes(raw) ? raw : 'info');
  const readTip = (attrs) => {
    try {
      return singleLine(decodeURIComponent(attrs?.tip || ''));
    } catch {
      return singleLine(attrs?.tip || '');
    }
  };
  const insideBlocked = (value) =>
    ['core/link', 'core/code'].some((name) => {
      if (getActiveFormat(value, name)) return true;
      const i = value.end;
      return typeof i === 'number' && Boolean(value.formats?.[i - 1]?.some((f) => f.type === name) && value.formats?.[i]?.some((f) => f.type === name));
    });

  function TooltipEdit({ value, onChange, onFocus, isObjectActive, activeObjectAttributes, contentRef }) {
    const activeKey = isObjectActive ? `${value.start}:${activeObjectAttributes?.tip ?? ''}:${activeObjectAttributes?.icon ?? ''}` : null;
    const [open, setOpen] = useState(false);
    const [text, setText] = useState('');
    const [icon, setIcon] = useState('info');
    const insertPosRef = useRef(value.end ?? value.text.length);

    const isDisabled = !isObjectActive && insideBlocked(value);
    const anchor = useAnchor({
      editableContentElement: contentRef?.current,
      settings: { ...settings, isActive: isObjectActive },
    });

    const openWith = (attrs) => {
      setText(attrs ? readTip(attrs) : '');
      setIcon(attrs ? safeIcon(attrs.icon) : 'info');
      setOpen(true);
    };
    const close = () => {
      setOpen(false);
      onFocus();
    };

    // Unwrap any link format applied across a tooltip marker.
    useEffect(() => {
      if (!value.text?.includes('\uFFFC')) return;
      let next = null;
      for (let i = value.text.indexOf('\uFFFC'); i !== -1; i = value.text.indexOf('\uFFFC', i + 1)) {
        if (value.replacements[i]?.type === FORMAT && value.formats[i]?.some((f) => f.type === 'core/link')) {
          next ??= value.formats.slice();
          const kept = value.formats[i].filter((f) => f.type !== 'core/link');
          next[i] = kept.length ? kept : undefined;
        }
      }
      if (next) onChange({ ...value, formats: next });
    }, [value, onChange]);

    // Sync draft/popover on tooltip selection and reopen if clicked again after Escape.
    useEffect(() => {
      if (!isObjectActive) {
        setOpen(false);
        return;
      }
      openWith(activeObjectAttributes);
      const node = contentRef?.current;
      if (!node) return;
      const onClick = (e) => {
        if (e.target?.closest?.('span.gd-tooltip')) openWith(activeObjectAttributes);
      };
      node.addEventListener('click', onClick, true);
      return () => node.removeEventListener('click', onClick, true);
    }, [contentRef, isObjectActive, activeKey]);

    function onToolbarClick() {
      if (isDisabled) return;
      insertPosRef.current = typeof value.end === 'number' ? value.end : (value.start ?? value.text.length);
      openWith(isObjectActive ? activeObjectAttributes : null);
    }

    function onSubmit(event) {
      event.preventDefault();
      const cleaned = singleLine(text);
      if (!cleaned.trim()) return;
      const replacement = { type: FORMAT, attributes: { tip: encodeURIComponent(cleaned), icon: safeIcon(icon) } };
      if (isObjectActive && typeof value.start === 'number') {
        const replacements = value.replacements.slice();
        replacements[value.start] = replacement;
        onChange({ ...value, replacements, start: value.start + 1, end: value.start + 1 });
      } else {
        const pos = Math.max(0, Math.min(insertPosRef.current, value.text.length));
        onChange(insertObject(value, replacement, pos, pos));
      }
      close();
    }

    const onRemove = () => {
      if (typeof value.start === 'number') onChange(remove(value, value.start, value.start + 1));
      close();
    };
    const onKeyDown = (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };

    return el(
      Fragment,
      null,
      el(RichTextToolbarButton, {
        icon: 'info-outline',
        title: __('Tooltip', 'gutendocs'),
        onClick: onToolbarClick,
        isActive: open || isObjectActive,
        isDisabled,
        disabled: isDisabled,
      }),
      open &&
        el(
          Popover,
          { anchor, placement: 'bottom-start', offset: 8, shift: true, focusOnMount: 'firstElement', className: 'gd-tooltip-popover', onClose: close },
          el(
            'form',
            { className: 'gd-tooltip-popover__form', onSubmit, onKeyDown },
            el(TextControl, { label: __('Tooltip text', 'gutendocs'), value: text, placeholder: __('Explain this term...', 'gutendocs'), onChange: setText, __nextHasNoMarginBottom: true }),
            el(SelectControl, { label: __('Icon', 'gutendocs'), value: icon, options: ICON_OPTIONS, onChange: setIcon, __nextHasNoMarginBottom: true }),
            el(
              'div',
              { className: 'gd-tooltip-popover__actions' },
              el(Button, { type: 'submit', variant: 'primary', size: 'compact', disabled: !singleLine(text).trim() }, __('Apply', 'gutendocs')),
              isObjectActive && el(Button, { type: 'button', variant: 'tertiary', isDestructive: true, size: 'compact', onClick: onRemove }, __('Remove', 'gutendocs')),
            ),
          ),
        ),
    );
  }

  const settings = {
    name: FORMAT,
    title: __('Tooltip', 'gutendocs'),
    tagName: 'span',
    className: 'gd-tooltip',
    attributes: { tip: 'data-gd-tip', icon: 'data-gd-icon' },
    edit: TooltipEdit,
  };

  registerFormatType(FORMAT, settings);
})();
